-- INACTIVE forward candidate041. No production migration, provider appointment or payment authority is created.
-- Source-input handoff is not work-product delivery, customer acceptance or settlement.
CREATE TABLE migration_delivery_bindings(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),migration_id uuid NOT NULL UNIQUE REFERENCES migration_requests(id),
 snapshot_id uuid NOT NULL REFERENCES snapshots(id),approved_by uuid NOT NULL REFERENCES users(id),approval_session uuid NOT NULL REFERENCES sessions(id),
 grant_data jsonb NOT NULL,grant_digest text NOT NULL CHECK(grant_digest~'^[a-f0-9]{64}$'),
 package_digest text CHECK(package_digest~'^[a-f0-9]{64}$'),committed_by uuid REFERENCES users(id),committed_at timestamptz,
 received_by uuid REFERENCES users(id),received_at timestamptz,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK((package_digest IS NULL)=(committed_by IS NULL) AND (committed_by IS NULL)=(committed_at IS NULL)),
 CHECK((received_by IS NULL)=(received_at IS NULL) AND (received_by IS NULL OR package_digest IS NOT NULL))
);
CREATE TABLE migration_delivery_events(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,binding_id uuid NOT NULL REFERENCES migration_delivery_bindings(id),
 actor_id uuid NOT NULL REFERENCES users(id),session_id uuid NOT NULL REFERENCES sessions(id),
 kind text NOT NULL CHECK(kind IN('CUSTOMER_BOUND_SOURCE','CUSTOMER_COMMITTED_PACKAGE','PROVIDER_ACKNOWLEDGED_SOURCE')),
 digest text NOT NULL CHECK(digest~'^[a-f0-9]{64}$'),created_at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(binding_id,kind)
);
ALTER TABLE migration_delivery_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE migration_delivery_events ENABLE ROW LEVEL SECURITY;
-- No direct app/worker table privileges. Only bound functions return explicit metadata projections.
CREATE FUNCTION eb.migration_delivery_session(sid uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF session_user<>'exitbond_app' OR sid IS NULL OR eb.user_id() IS NULL THEN RAISE EXCEPTION 'Current assured session required' USING ERRCODE='42501';END IF;
 PERFORM s.id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=sid AND s.user_id=eb.user_id() AND NOT u.disabled AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND s.mfa AND s.assurance_policy='OIDC_ACR2_V1' AND s.auth_time<=clock_timestamp() AND s.auth_time>=clock_timestamp()-interval '5 minutes' FOR SHARE OF s,u;
 IF NOT FOUND THEN RAISE EXCEPTION 'Current assured session required' USING ERRCODE='42501';END IF;
END $$;
CREATE FUNCTION eb.migration_delivery_owner(org uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 PERFORM m.user_id FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=org AND m.user_id=eb.user_id() AND m.role='customer_owner' AND m.revoked_at IS NULL AND NOT u.disabled FOR SHARE OF m,u;
 IF NOT FOUND THEN RAISE EXCEPTION 'Current customer owner required' USING ERRCODE='42501';END IF;
END $$;
CREATE FUNCTION eb.migration_delivery_live(target uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM migration_delivery_bindings b JOIN migration_requests m ON m.id=b.migration_id JOIN claims c ON c.id=m.claim_id JOIN agreements a ON a.id=c.agreement_id JOIN snapshots s ON s.id=b.snapshot_id JOIN migration_providers p ON p.id=m.provider_id JOIN memberships owner ON owner.organization_id=m.customer_id AND owner.user_id=b.approved_by JOIN users u ON u.id=owner.user_id
 WHERE b.id=target AND m.state NOT IN('PAID','CANCELLED') AND m.provider_id::text=b.grant_data->>'providerId'
 AND NOT(m.request_data->'grant' ? 'revokedAt') AND jsonb_typeof(m.request_data#>'{grant,expiresAt}')='number'
 AND (m.request_data#>>'{grant,expiresAt}')::numeric>extract(epoch FROM clock_timestamp())*1000
 AND m.request_data#>'{grant,objectIds}'=b.grant_data->'objectIds'
 AND to_timestamp((m.request_data#>>'{grant,expiresAt}')::numeric/1000)= (b.grant_data->>'expiresAt')::timestamptz
 AND p.revoked_at IS NULL AND p.valid_until>clock_timestamp() AND owner.role='customer_owner' AND owner.revoked_at IS NULL AND NOT u.disabled
 AND a.acceptance='ACCEPTED' AND a.customer_id=m.customer_id AND a.terms_digest=b.grant_data->>'termsDigest'
 AND s.agreement_id=a.id AND s.job_id::text=b.grant_data->>'snapshotId' AND s.manifest_digest=b.grant_data->>'sourceManifestDigest'
 AND s.state IN('EXPORTED','VERIFIED') AND jsonb_typeof(s.encryption_recipient_fingerprints)='array'
 AND NOT(s.encryption_recipient_fingerprints ? (b.grant_data->>'providerRecipientFingerprint'))) $$;
CREATE FUNCTION eb.migration_delivery_view(mid uuid,bid uuid,sid uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE b migration_delivery_bindings;m migration_requests;
BEGIN
 PERFORM eb.migration_delivery_session(sid);
 SELECT * INTO m FROM migration_requests WHERE id=mid FOR UPDATE;
 SELECT * INTO b FROM migration_delivery_bindings WHERE id=bid AND migration_id=mid;
 IF b.id IS NULL OR m.id IS NULL OR (eb.role(m.customer_id)='customer_owner' OR eb.provider_member(m.provider_id)) IS NOT TRUE THEN RAISE EXCEPTION 'Source binding unavailable' USING ERRCODE='P0002';END IF;
 IF NOT eb.migration_delivery_live(b.id) THEN RAISE EXCEPTION 'Source grant is no longer current' USING ERRCODE='42501';END IF;
 RETURN jsonb_build_object('id',b.id,'grant',b.grant_data,'grantDigest',b.grant_digest,'packageDigest',b.package_digest,'sourceReceived',b.received_by IS NOT NULL,'artifactAccess','CUSTOMER_MANAGED_FILE_HANDOFF','migrationWorkCompleted',false,'paymentExecuted',false);
END $$;
CREATE FUNCTION eb.migration_delivery_bind(mid uuid,snapshot uuid,expected integer,recipient text,sid uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE m migration_requests;s snapshots;a agreements;c claims;g jsonb;fingerprint text;bid uuid;existing migration_delivery_bindings;
BEGIN
 PERFORM eb.migration_delivery_session(sid);
 SELECT * INTO m FROM migration_requests WHERE id=mid FOR UPDATE;
 IF m.id IS NULL THEN RAISE EXCEPTION 'Migration unavailable' USING ERRCODE='P0002';END IF;
 PERFORM eb.migration_delivery_owner(m.customer_id);
 IF expected IS NULL OR m.revision<>expected THEN RAISE EXCEPTION 'Migration revision changed' USING ERRCODE='40001';END IF;
 IF recipient IS NULL OR recipient!~'^age1[0-9a-z]{58}$' THEN RAISE EXCEPTION 'Age recipient required' USING ERRCODE='22023';END IF;
 SELECT * INTO c FROM claims WHERE id=m.claim_id;
 SELECT * INTO a FROM agreements WHERE id=c.agreement_id;
 SELECT * INTO s FROM snapshots WHERE id=snapshot AND agreement_id=a.id FOR SHARE;
 fingerprint:=encode(public.digest(recipient,'sha256'),'hex');
 IF s.id IS NULL OR s.state NOT IN('EXPORTED','VERIFIED') OR s.manifest_digest IS NULL OR s.manifest_digest!~'^[a-f0-9]{64}$'
 OR jsonb_typeof(s.encryption_recipient_fingerprints) IS DISTINCT FROM 'array' OR jsonb_array_length(s.encryption_recipient_fingerprints)<1
 OR s.encryption_recipient_fingerprints ? fingerprint OR a.acceptance<>'ACCEPTED' OR a.customer_id<>m.customer_id
 OR a.terms_digest IS DISTINCT FROM (c.policy->>'termsDigest') OR c.state<>'FINAL' OR c.case_data#>>'{decision,approvedBy}' IS NULL THEN RAISE EXCEPTION 'Source snapshot or recipient unavailable' USING ERRCODE='23514';END IF;
 IF m.provider_id IS NULL OR m.state IN('PAID','CANCELLED') OR jsonb_typeof(m.request_data->'grant') IS DISTINCT FROM 'object'
 OR m.request_data->'grant' ? 'revokedAt' OR jsonb_typeof(m.request_data#>'{grant,expiresAt}') IS DISTINCT FROM 'number'
 OR jsonb_typeof(m.request_data#>'{grant,objectIds}') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Live scoped grant required' USING ERRCODE='42501';END IF;
 PERFORM p.id FROM migration_providers p WHERE p.id=m.provider_id AND p.revoked_at IS NULL AND p.valid_until>clock_timestamp() FOR SHARE;
 IF NOT FOUND OR (m.request_data#>>'{grant,expiresAt}')::numeric<=extract(epoch FROM clock_timestamp())*1000 THEN RAISE EXCEPTION 'Live provider grant required' USING ERRCODE='42501';END IF;
 IF jsonb_array_length(m.request_data#>'{grant,objectIds}') NOT BETWEEN 1 AND 2000 OR jsonb_typeof(a.terms#>'{scope,requiredObjectIds}') IS DISTINCT FROM 'array' OR jsonb_typeof(m.request_data->'allowedObjectIds') IS DISTINCT FROM 'array'
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(m.request_data#>'{grant,objectIds}') AS ids(value) WHERE jsonb_typeof(value)<>'string' OR value#>>'{}' !~'^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$' OR (m.request_data->'allowedObjectIds' @> jsonb_build_array(value)) IS NOT TRUE OR (a.terms#>'{scope,requiredObjectIds}' @> jsonb_build_array(value)) IS NOT TRUE)
 OR (SELECT count(DISTINCT value) FROM jsonb_array_elements(m.request_data#>'{grant,objectIds}'))<>jsonb_array_length(m.request_data#>'{grant,objectIds}') THEN RAISE EXCEPTION 'Exact bounded source scope required' USING ERRCODE='23514';END IF;
 SELECT * INTO existing FROM migration_delivery_bindings WHERE migration_id=mid;
 IF existing.id IS NOT NULL THEN
  IF existing.snapshot_id<>snapshot OR existing.grant_data->>'providerRecipient'<>recipient OR (existing.grant_data->>'migrationRevision')::integer<>expected THEN RAISE EXCEPTION 'Source binding is immutable' USING ERRCODE='23514';END IF;
  RETURN eb.migration_delivery_view(mid,existing.id,sid);
 END IF;
 g:=jsonb_build_object('format','exitbond-migration-delivery-grant-v1','migrationId',mid,'claimId',m.claim_id,'customerId',m.customer_id,'providerId',m.provider_id,'agreementId',a.id,'termsDigest',a.terms_digest,'snapshotRecordId',s.id,'snapshotId',s.job_id,'sourceManifestDigest',s.manifest_digest,'migrationRevision',m.revision,'objectIds',m.request_data#>'{grant,objectIds}','providerRecipient',recipient,'providerRecipientFingerprint',fingerprint,'issuedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'expiresAt',to_char(to_timestamp((m.request_data#>>'{grant,expiresAt}')::numeric/1000) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
 INSERT INTO migration_delivery_bindings(migration_id,snapshot_id,approved_by,approval_session,grant_data,grant_digest) VALUES(mid,snapshot,eb.user_id(),sid,g,encode(public.digest(eb.drill_canonical_json(g),'sha256'),'hex')) RETURNING id INTO bid;
 INSERT INTO migration_delivery_events(binding_id,actor_id,session_id,kind,digest) VALUES(bid,eb.user_id(),sid,'CUSTOMER_BOUND_SOURCE',encode(public.digest(eb.drill_canonical_json(g),'sha256'),'hex'));
 RETURN eb.migration_delivery_view(mid,bid,sid);
END $$;
CREATE FUNCTION eb.migration_delivery_record(mid uuid,bid uuid,grant_hash text,package_hash text,received boolean,sid uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE m migration_requests;b migration_delivery_bindings;
BEGIN
 PERFORM eb.migration_delivery_session(sid);
 SELECT * INTO m FROM migration_requests WHERE id=mid FOR UPDATE;
 SELECT * INTO b FROM migration_delivery_bindings WHERE id=bid AND migration_id=mid FOR UPDATE;
 IF m.id IS NULL OR b.id IS NULL THEN RAISE EXCEPTION 'Source binding unavailable' USING ERRCODE='P0002';END IF;
 IF received IS NULL OR grant_hash IS NULL OR package_hash IS NULL OR grant_hash!~'^[a-f0-9]{64}$' OR package_hash!~'^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Exact digest pair required' USING ERRCODE='22023';END IF;
 IF received THEN
  PERFORM pm.user_id FROM migration_provider_members pm JOIN migration_providers p ON p.id=pm.provider_id WHERE p.id=m.provider_id AND pm.user_id=eb.user_id() AND pm.revoked_at IS NULL AND p.revoked_at IS NULL AND p.valid_until>clock_timestamp() FOR SHARE OF pm,p;
  IF NOT FOUND THEN RAISE EXCEPTION 'Current assigned provider required' USING ERRCODE='42501';END IF;
 ELSE PERFORM eb.migration_delivery_owner(m.customer_id);END IF;
 IF NOT eb.migration_delivery_live(bid) THEN RAISE EXCEPTION 'Source grant is no longer current' USING ERRCODE='42501';END IF;
 IF b.grant_digest<>grant_hash OR (b.package_digest IS NOT NULL AND b.package_digest<>package_hash) OR (received AND b.package_digest IS NULL) THEN RAISE EXCEPTION 'Exact committed package required' USING ERRCODE='23514';END IF;
 IF received AND b.received_by IS NULL THEN
  UPDATE migration_delivery_bindings SET received_by=eb.user_id(),received_at=clock_timestamp() WHERE id=bid;
  INSERT INTO migration_delivery_events(binding_id,actor_id,session_id,kind,digest) VALUES(bid,eb.user_id(),sid,'PROVIDER_ACKNOWLEDGED_SOURCE',package_hash);
 ELSIF NOT received AND b.package_digest IS NULL THEN
  UPDATE migration_delivery_bindings SET package_digest=package_hash,committed_by=eb.user_id(),committed_at=clock_timestamp() WHERE id=bid;
  INSERT INTO migration_delivery_events(binding_id,actor_id,session_id,kind,digest) VALUES(bid,eb.user_id(),sid,'CUSTOMER_COMMITTED_PACKAGE',package_hash);
 END IF;
 RETURN eb.migration_delivery_view(mid,bid,sid);
END $$;
CREATE FUNCTION eb.migration_delivery_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$ BEGIN
 IF (OLD.id,OLD.migration_id,OLD.snapshot_id,OLD.approved_by,OLD.approval_session,OLD.grant_data,OLD.grant_digest,OLD.created_at) IS DISTINCT FROM (NEW.id,NEW.migration_id,NEW.snapshot_id,NEW.approved_by,NEW.approval_session,NEW.grant_data,NEW.grant_digest,NEW.created_at)
 OR (OLD.package_digest IS NOT NULL AND (OLD.package_digest,OLD.committed_by,OLD.committed_at) IS DISTINCT FROM (NEW.package_digest,NEW.committed_by,NEW.committed_at))
 OR (OLD.received_by IS NOT NULL AND (OLD.received_by,OLD.received_at) IS DISTINCT FROM (NEW.received_by,NEW.received_at)) THEN RAISE EXCEPTION 'Source binding and receipts are immutable' USING ERRCODE='23514';END IF;RETURN NEW;
END $$;
CREATE TRIGGER migration_delivery_immutable BEFORE UPDATE ON migration_delivery_bindings FOR EACH ROW EXECUTE FUNCTION eb.migration_delivery_immutable();
CREATE FUNCTION eb.migration_bound_grant_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM migration_delivery_bindings WHERE migration_id=OLD.id) AND ((OLD.provider_id,OLD.request_data#>'{grant,objectIds}',OLD.request_data#>'{grant,expiresAt}') IS DISTINCT FROM (NEW.provider_id,NEW.request_data#>'{grant,objectIds}',NEW.request_data#>'{grant,expiresAt}') OR (OLD.request_data->'grant' ? 'revokedAt' AND OLD.request_data#>'{grant,revokedAt}' IS DISTINCT FROM NEW.request_data#>'{grant,revokedAt}')) THEN RAISE EXCEPTION 'Bound source scope immutable; revocation remains terminal' USING ERRCODE='23514';END IF;RETURN NEW;
END $$;
CREATE TRIGGER migration_bound_grant_guard BEFORE UPDATE ON migration_requests FOR EACH ROW EXECUTE FUNCTION eb.migration_bound_grant_guard();
REVOKE ALL ON FUNCTION eb.migration_delivery_session(uuid),eb.migration_delivery_owner(uuid),eb.migration_delivery_live(uuid),eb.migration_delivery_view(uuid,uuid,uuid),eb.migration_delivery_bind(uuid,uuid,integer,text,uuid),eb.migration_delivery_record(uuid,uuid,text,text,boolean,uuid),eb.migration_delivery_immutable(),eb.migration_bound_grant_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.migration_delivery_view(uuid,uuid,uuid),eb.migration_delivery_bind(uuid,uuid,integer,text,uuid),eb.migration_delivery_record(uuid,uuid,text,text,boolean,uuid) TO exitbond_app;
