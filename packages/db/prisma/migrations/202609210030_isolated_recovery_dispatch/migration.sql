-- FROZEN2026-09-21: isolated drill consent, durable dispatch and narrow broker authority. Never rewrite after application.
ALTER TABLE snapshots ADD COLUMN encryption_recipient_fingerprints jsonb;
ALTER TABLE snapshots ADD CONSTRAINT snapshot_recipient_metadata CHECK(encryption_recipient_fingerprints IS NULL OR(jsonb_typeof(encryption_recipient_fingerprints)='array' AND jsonb_array_length(encryption_recipient_fingerprints) BETWEEN 1 AND 10));
CREATE TABLE drill_grants(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),snapshot_id uuid NOT NULL REFERENCES snapshots(id),customer_id uuid NOT NULL REFERENCES organizations(id),created_by uuid NOT NULL REFERENCES users(id),approved_by uuid REFERENCES users(id),
 terms_digest text NOT NULL CHECK(terms_digest~'^[a-f0-9]{64}$'),manifest_digest text NOT NULL CHECK(manifest_digest~'^[a-f0-9]{64}$'),recipient_fingerprint text NOT NULL CHECK(recipient_fingerprint~'^[a-f0-9]{64}$'),
 wrapping_key_arn text NOT NULL,wrapping_key_fingerprint text NOT NULL CHECK(wrapping_key_fingerprint~'^[a-f0-9]{64}$'),ciphertext_base64 text,
 state text NOT NULL DEFAULT 'DRAFT' CHECK(state IN('DRAFT','ACTIVE','REVOKED')),expires_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),approved_at timestamptz,revoked_at timestamptz,
 CHECK(expires_at>created_at),CHECK((approved_by IS NULL)=(approved_at IS NULL)),CHECK(ciphertext_base64 IS NULL OR octet_length(decode(ciphertext_base64,'base64'))=512)
);
ALTER TABLE drill_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY drill_grants_customer ON drill_grants FOR SELECT USING(eb.role(customer_id)='customer_owner');
GRANT SELECT ON drill_grants TO exitbond_app;
ALTER TABLE recovery_drill_jobs ADD COLUMN requested_grant_id uuid REFERENCES drill_grants(id);
REVOKE INSERT ON recovery_drill_jobs FROM exitbond_app;
GRANT INSERT(id,snapshot_id,requested_by) ON recovery_drill_jobs TO exitbond_app;
CREATE UNIQUE INDEX one_job_per_drill_grant ON recovery_drill_jobs(requested_grant_id) WHERE requested_grant_id IS NOT NULL;
CREATE FUNCTION eb.distinct_drill_recipients(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$ SELECT jsonb_typeof(value)='array' AND (SELECT count(DISTINCT item) FROM jsonb_array_elements_text(value) item WHERE item~'^[a-f0-9]{64}$')>=2 $$;
CREATE TABLE isolated_drill_dispatches(
 id uuid PRIMARY KEY,job_id uuid NOT NULL UNIQUE REFERENCES recovery_drill_jobs(id),grant_id uuid NOT NULL UNIQUE REFERENCES drill_grants(id),
 configuration jsonb NOT NULL,request_text text NOT NULL CHECK(length(request_text)<=8192),request_digest text NOT NULL CHECK(request_digest~'^[a-f0-9]{64}$'),client_token uuid NOT NULL UNIQUE,
 state text NOT NULL DEFAULT 'PREPARED' CHECK(state IN('PREPARED','SUBMITTING','UNKNOWN','STARTED','SUCCEEDED','FAILED','BLOCKED','CANCELLED')),
 task_arn text,first_submitted_at timestamptz,available_at timestamptz NOT NULL DEFAULT now(),lease_token uuid,lease_until timestamptz,attempts integer NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),error_code text,
 CHECK(request_digest=encode(digest(convert_to(request_text,'UTF8'),'sha256'),'hex'))
);
CREATE TABLE isolated_drill_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,dispatch_id uuid NOT NULL REFERENCES isolated_drill_dispatches(id),state text NOT NULL,event_code text NOT NULL,occurred_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE isolated_drill_dispatches ENABLE ROW LEVEL SECURITY;
CREATE POLICY isolated_drill_visibility ON isolated_drill_dispatches FOR SELECT USING(EXISTS(SELECT 1 FROM drill_grants g WHERE g.id=grant_id AND eb.role(g.customer_id)='customer_owner'));
GRANT SELECT ON isolated_drill_dispatches TO exitbond_app;
CREATE ROLE exitbond_drill_broker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
GRANT USAGE ON SCHEMA public,eb TO exitbond_drill_broker;
GRANT SELECT ON exitbond_migrations TO exitbond_app,exitbond_worker,exitbond_drill_broker;

CREATE FUNCTION eb.drill_grant_valid(gid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM drill_grants g JOIN snapshots s ON s.id=g.snapshot_id JOIN agreements a ON a.id=s.agreement_id JOIN memberships m ON m.organization_id=g.customer_id AND m.user_id=g.approved_by JOIN users u ON u.id=m.user_id
 WHERE g.id=gid AND g.state='ACTIVE' AND g.expires_at>now() AND m.role='customer_owner' AND m.revoked_at IS NULL AND NOT u.disabled AND a.customer_id=g.customer_id AND a.terms_digest=g.terms_digest AND a.acceptance='ACCEPTED' AND s.manifest_digest=g.manifest_digest AND s.state IN('EXPORTED','VERIFIED','STALE') AND s.encryption_recipient_fingerprints ? g.recipient_fingerprint AND eb.distinct_drill_recipients(s.encryption_recipient_fingerprints) AND a.terms->'scope'->'recipientFingerprints' ? g.recipient_fingerprint) $$;
CREATE FUNCTION eb.create_drill_grant(sid uuid,recipient text,key_arn text,key_fingerprint text) RETURNS drill_grants LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE s snapshots;a agreements;g drill_grants;BEGIN
 SELECT * INTO s FROM snapshots WHERE id=sid;SELECT * INTO a FROM agreements WHERE id=s.agreement_id FOR UPDATE;
 IF a.id IS NULL OR eb.role(a.customer_id) IS DISTINCT FROM 'customer_owner' OR a.acceptance<>'ACCEPTED' OR s.state NOT IN('EXPORTED','VERIFIED','STALE') OR s.manifest_digest IS NULL OR s.encryption_recipient_fingerprints IS NULL OR NOT(s.encryption_recipient_fingerprints ? recipient) OR NOT eb.distinct_drill_recipients(s.encryption_recipient_fingerprints) OR NOT(a.terms->'scope'->'recipientFingerprints' ? recipient) THEN RAISE EXCEPTION 'Explicitly accepted distinct drill recipient and actual export metadata required' USING ERRCODE='23514';END IF;
 IF(SELECT count(*) FROM drill_grants WHERE customer_id=a.customer_id AND state IN('DRAFT','ACTIVE') AND expires_at>now())>=20 THEN RAISE EXCEPTION 'Active drill grant quota exceeded' USING ERRCODE='23514';END IF;
 INSERT INTO drill_grants(snapshot_id,customer_id,created_by,terms_digest,manifest_digest,recipient_fingerprint,wrapping_key_arn,wrapping_key_fingerprint,expires_at) VALUES(sid,a.customer_id,eb.user_id(),a.terms_digest,s.manifest_digest,recipient,key_arn,key_fingerprint,date_trunc('second',now()+interval '24 hours')) RETURNING * INTO g;
 PERFORM eb.audit(a.customer_id,'drill.grant.drafted',g.id::text,jsonb_build_object('snapshotId',sid,'recipientFingerprint',recipient,'expiresAt',g.expires_at));RETURN g;
END $$;
CREATE FUNCTION eb.approve_drill_grant(gid uuid,ciphertext text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE g drill_grants;BEGIN SELECT * INTO g FROM drill_grants WHERE id=gid FOR UPDATE;
 IF g.id IS NULL OR eb.role(g.customer_id) IS DISTINCT FROM 'customer_owner' OR g.state<>'DRAFT' OR g.expires_at<=now() OR length(ciphertext)<>684 OR octet_length(decode(ciphertext,'base64'))<>512 THEN RAISE EXCEPTION 'Drill approval denied' USING ERRCODE='23514';END IF;
 UPDATE drill_grants SET state='ACTIVE',ciphertext_base64=ciphertext,approved_by=eb.user_id(),approved_at=now() WHERE id=gid;
 IF NOT eb.drill_grant_valid(gid) THEN RAISE EXCEPTION 'Drill snapshot/terms/recipient changed' USING ERRCODE='23514';END IF;
 PERFORM eb.audit(g.customer_id,'drill.grant.approved',gid::text,jsonb_build_object('snapshotId',g.snapshot_id,'independentCustomerKeyNotSupplied',true));END $$;
CREATE FUNCTION eb.revoke_drill_grant(gid uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE g drill_grants;BEGIN
 SELECT * INTO g FROM drill_grants WHERE id=gid FOR UPDATE;
 IF g.id IS NULL OR eb.role(g.customer_id) IS DISTINCT FROM 'customer_owner' THEN RAISE EXCEPTION 'Drill revocation denied';END IF;
 UPDATE drill_grants SET state='REVOKED',revoked_at=coalesce(revoked_at,now()) WHERE id=gid;
 UPDATE recovery_drill_jobs SET state='CANCELLED',lease_until=NULL,error_code='CUSTOMER_GRANT_REVOKED',updated_at=now() WHERE requested_grant_id=gid AND state IN('QUEUED','RUNNING');
 PERFORM eb.audit(g.customer_id,'drill.grant.revoked',gid::text,jsonb_build_object('alreadyProcessedPlaintextCannotBeRecalled',true));END $$;
CREATE FUNCTION eb.request_isolated_drill(gid uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE g drill_grants;jid uuid;BEGIN
 SELECT * INTO g FROM drill_grants WHERE id=gid FOR UPDATE;
 IF g.id IS NULL OR eb.role(g.customer_id) IS DISTINCT FROM 'customer_owner' OR NOT eb.drill_grant_valid(gid) THEN RAISE EXCEPTION 'Active customer drill grant required' USING ERRCODE='23514';END IF;
 SELECT id INTO jid FROM recovery_drill_jobs WHERE requested_grant_id=gid;IF jid IS NOT NULL THEN RETURN jid;END IF;
 INSERT INTO recovery_drill_jobs(snapshot_id,requested_by,requested_grant_id) VALUES(g.snapshot_id,eb.user_id(),gid) ON CONFLICT DO NOTHING RETURNING id INTO jid;
 IF jid IS NULL THEN RAISE EXCEPTION 'Another drill is already active for this snapshot' USING ERRCODE='23505';END IF;
 PERFORM eb.audit(g.customer_id,'drill.isolated.requested',jid::text,jsonb_build_object('grantId',gid));RETURN jid;END $$;
CREATE FUNCTION eb.isolated_drill_candidates() RETURNS TABLE(job_id uuid,grant_id uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'Dispatcher role required';END IF;
 RETURN QUERY SELECT j.id,g.id FROM recovery_drill_jobs j JOIN drill_grants g ON g.id=j.requested_grant_id AND g.snapshot_id=j.snapshot_id WHERE j.state='QUEUED' AND eb.drill_grant_valid(g.id) AND NOT EXISTS(SELECT 1 FROM isolated_drill_dispatches d WHERE d.job_id=j.id OR d.grant_id=g.id) AND eb.recovery_operator((SELECT s.agreement_id FROM snapshots s WHERE s.id=j.snapshot_id),j.requested_by) ORDER BY j.created_at LIMIT 10;
END $$;
CREATE FUNCTION eb.prepare_isolated_drill(did uuid,jid uuid,gid uuid,config jsonb,request_json text,request_hash text,token uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE j recovery_drill_jobs;g drill_grants;BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'Dispatcher role required';END IF;
 SELECT * INTO g FROM drill_grants WHERE id=gid FOR UPDATE;SELECT * INTO j FROM recovery_drill_jobs WHERE id=jid FOR UPDATE;
 IF j.id IS NULL OR j.state<>'QUEUED' OR j.requested_grant_id IS DISTINCT FROM gid OR g.snapshot_id<>j.snapshot_id OR NOT eb.drill_grant_valid(gid) OR NOT eb.recovery_operator((SELECT agreement_id FROM snapshots WHERE id=j.snapshot_id),j.requested_by) THEN RETURN false;END IF;
 IF (request_json::jsonb->>'clientToken') IS DISTINCT FROM token::text OR (request_json::jsonb->>'startedBy') IS DISTINCT FROM did::text THEN RAISE EXCEPTION 'Dispatch request binding mismatch';END IF;
 INSERT INTO isolated_drill_dispatches(id,job_id,grant_id,configuration,request_text,request_digest,client_token) VALUES(did,jid,gid,config,request_json,request_hash,token) ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RETURN false;END IF;
 UPDATE recovery_drill_jobs SET state='RUNNING',attempts=attempts+1,lease_until=g.expires_at,updated_at=now() WHERE id=jid;
 INSERT INTO isolated_drill_events(dispatch_id,state,event_code) VALUES(did,'PREPARED','REQUEST_DURABLY_PREPARED');RETURN true;
END $$;
CREATE FUNCTION eb.claim_isolated_dispatch(target uuid DEFAULT NULL) RETURNS SETOF isolated_drill_dispatches LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE d isolated_drill_dispatches;BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'Dispatcher role required';END IF;
 SELECT * INTO d FROM isolated_drill_dispatches WHERE state IN('PREPARED','SUBMITTING','UNKNOWN','STARTED') AND available_at<=now() AND(lease_until IS NULL OR lease_until<=now()) AND(target IS NULL OR id=target) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1;
 IF d.id IS NULL THEN RETURN;END IF;
 UPDATE isolated_drill_dispatches SET lease_token=gen_random_uuid(),lease_until=now()+interval '2 minutes',attempts=attempts+1,updated_at=now() WHERE id=d.id RETURNING * INTO d;RETURN NEXT d;
END $$;
CREATE FUNCTION eb.dispatch_authorized(did uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT EXISTS(SELECT 1 FROM isolated_drill_dispatches d JOIN recovery_drill_jobs j ON j.id=d.job_id JOIN snapshots s ON s.id=j.snapshot_id WHERE d.id=did AND d.state IN('PREPARED','SUBMITTING','UNKNOWN','STARTED') AND j.state='RUNNING' AND eb.drill_grant_valid(d.grant_id) AND eb.recovery_operator(s.agreement_id,j.requested_by)) $$;
CREATE FUNCTION eb.record_isolated_dispatch(did uuid,token uuid,next_state text,code text,task text DEFAULT NULL) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE d isolated_drill_dispatches;BEGIN
 IF session_user<>'exitbond_worker' OR next_state NOT IN('SUBMITTING','UNKNOWN','STARTED','FAILED','BLOCKED','CANCELLED') OR code !~ '^[A-Z0-9_]{1,100}$' THEN RAISE EXCEPTION 'Dispatcher write denied';END IF;
 SELECT * INTO d FROM isolated_drill_dispatches WHERE id=did FOR UPDATE;
 IF d.id IS NULL OR d.lease_token IS DISTINCT FROM token OR d.lease_until<=now() OR d.state NOT IN('PREPARED','SUBMITTING','UNKNOWN','STARTED') THEN RETURN false;END IF;
 IF next_state NOT IN('CANCELLED','BLOCKED') AND NOT eb.dispatch_authorized(did) THEN RETURN false;END IF;
 IF task IS NOT NULL AND d.task_arn IS NOT NULL AND task<>d.task_arn THEN RAISE EXCEPTION 'Task identity immutable';END IF;
 UPDATE isolated_drill_dispatches SET state=next_state,error_code=code,task_arn=coalesce(task_arn,task),first_submitted_at=CASE WHEN next_state='SUBMITTING' THEN coalesce(first_submitted_at,now()) ELSE first_submitted_at END,available_at=now()+interval '15 seconds',lease_until=CASE WHEN next_state='SUBMITTING' THEN lease_until ELSE NULL END,updated_at=now() WHERE id=did;
 IF next_state IN('FAILED','BLOCKED','CANCELLED') THEN UPDATE recovery_drill_jobs SET state=next_state,error_code=code,lease_until=NULL,updated_at=now() WHERE id=d.job_id AND state='RUNNING';END IF;
 INSERT INTO isolated_drill_events(dispatch_id,state,event_code) VALUES(did,next_state,code);RETURN true;END $$;

REVOKE ALL ON FUNCTION eb.drill_grant_valid(uuid),eb.create_drill_grant(uuid,text,text,text),eb.approve_drill_grant(uuid,text),eb.revoke_drill_grant(uuid),eb.request_isolated_drill(uuid),eb.isolated_drill_candidates(),eb.prepare_isolated_drill(uuid,uuid,uuid,jsonb,text,text,uuid),eb.claim_isolated_dispatch(uuid),eb.dispatch_authorized(uuid),eb.record_isolated_dispatch(uuid,uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.create_drill_grant(uuid,text,text,text),eb.approve_drill_grant(uuid,text),eb.revoke_drill_grant(uuid),eb.request_isolated_drill(uuid) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.isolated_drill_candidates(),eb.prepare_isolated_drill(uuid,uuid,uuid,jsonb,text,text,uuid),eb.claim_isolated_dispatch(uuid),eb.dispatch_authorized(uuid),eb.record_isolated_dispatch(uuid,uuid,text,text,text) TO exitbond_worker;

ALTER TABLE isolated_drill_dispatches ADD COLUMN served_bytes bigint NOT NULL DEFAULT 0 CHECK(served_bytes>=0);
ALTER TABLE isolated_drill_dispatches ADD COLUMN served_requests integer NOT NULL DEFAULT 0 CHECK(served_requests>=0);
CREATE FUNCTION eb.authorize_drill_broker(did uuid,task text,bytes integer) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d isolated_drill_dispatches;g drill_grants;j recovery_drill_jobs;s snapshots;c storage_connections;BEGIN
 IF session_user<>'exitbond_drill_broker' OR bytes NOT BETWEEN 0 AND 1048576 THEN RAISE EXCEPTION 'Broker role or chunk limit denied';END IF;
 SELECT * INTO d FROM isolated_drill_dispatches WHERE id=did FOR UPDATE;
 IF d.id IS NULL OR d.state<>'STARTED' OR d.task_arn IS DISTINCT FROM task OR NOT eb.dispatch_authorized(did) OR d.served_requests>=20000 OR d.served_bytes+bytes>2147483648 THEN RAISE EXCEPTION 'Drill capability denied';END IF;
 SELECT * INTO g FROM drill_grants WHERE id=d.grant_id;SELECT * INTO j FROM recovery_drill_jobs WHERE id=d.job_id;SELECT * INTO s FROM snapshots WHERE id=j.snapshot_id;
 SELECT sc.* INTO c FROM storage_connections sc JOIN agreement_connections ac ON ac.storage_id=sc.id WHERE ac.agreement_id=s.agreement_id;
 IF c.id IS NULL OR c.kind<>'AWS_S3' OR c.state<>'HEALTHY' OR c.organization_id<>g.customer_id THEN RAISE EXCEPTION 'Authorized customer storage unavailable';END IF;
 UPDATE isolated_drill_dispatches SET served_bytes=served_bytes+bytes,served_requests=served_requests+1 WHERE id=did;
 RETURN jsonb_build_object('dispatchId',d.id,'jobId',d.job_id,'taskArn',d.task_arn,'configuration',d.configuration,'grantId',g.id,'snapshotId',s.id,'agreementId',s.agreement_id,'termsDigest',g.terms_digest,'manifestDigest',g.manifest_digest,'recipientFingerprint',g.recipient_fingerprint,'expiresAt',g.expires_at,'wrappingKeyArn',g.wrapping_key_arn,'wrappingKeyFingerprint',g.wrapping_key_fingerprint,'ciphertextBase64',g.ciphertext_base64,'storageKey',s.storage_key,'publicationId',s.job_id,'objectCount',s.object_count,'storageConfiguration',c.configuration);
END $$;
CREATE FUNCTION eb.complete_isolated_drill(did uuid,task text,signed jsonb,passed boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d isolated_drill_dispatches;g drill_grants;j recovery_drill_jobs;s snapshots;BEGIN
 IF session_user<>'exitbond_drill_broker' THEN RAISE EXCEPTION 'Broker role required';END IF;
 SELECT * INTO d FROM isolated_drill_dispatches WHERE id=did FOR UPDATE;
 IF d.id IS NULL THEN RETURN false;END IF;
 SELECT * INTO g FROM drill_grants WHERE id=d.grant_id FOR SHARE;SELECT * INTO j FROM recovery_drill_jobs WHERE id=d.job_id FOR UPDATE;SELECT * INTO s FROM snapshots WHERE id=j.snapshot_id FOR SHARE;
 IF d.state<>'STARTED' OR d.task_arn IS DISTINCT FROM task OR j.state<>'RUNNING' OR NOT eb.dispatch_authorized(did) THEN RETURN false;END IF;
 IF signed->'report'->>'manifestDigest' IS DISTINCT FROM s.manifest_digest OR (signed->'report'->>'expiresAt')::timestamptz<=now() OR passed IS DISTINCT FROM(signed->'report'->>'result' IN('PASSED','PASSED_WITH_WARNINGS')) THEN RAISE EXCEPTION 'Signed report binding mismatch';END IF;
 UPDATE isolated_drill_dispatches SET state=CASE WHEN passed THEN 'SUCCEEDED' ELSE 'FAILED' END,lease_until=NULL,updated_at=now() WHERE id=did;
 UPDATE recovery_drill_jobs SET state=CASE WHEN passed THEN 'SUCCEEDED' ELSE 'FAILED' END,signed_report=signed,error_code=CASE WHEN passed THEN NULL ELSE 'DRILL_FAILED' END,lease_until=NULL,updated_at=now() WHERE id=j.id;
 UPDATE snapshots SET state=CASE WHEN passed THEN 'VERIFIED' ELSE 'FAILED' END,report=signed WHERE id=s.id AND state<>'DELETED';
 UPDATE agreements SET recovery_status=CASE WHEN passed THEN 'HEALTHY' ELSE 'DEGRADED' END,revision=revision+1 WHERE id=s.agreement_id AND(NOT passed OR(NOT EXISTS(SELECT 1 FROM snapshots n WHERE n.agreement_id=s.agreement_id AND n.created_at>s.created_at) AND NOT EXISTS(SELECT 1 FROM recovery_jobs f WHERE f.agreement_id=s.agreement_id AND f.state IN('FAILED','BLOCKED') AND f.created_at>s.created_at)));
 INSERT INTO isolated_drill_events(dispatch_id,state,event_code) VALUES(did,CASE WHEN passed THEN 'SUCCEEDED' ELSE 'FAILED' END,'MANAGED_SIGNED_REPORT_RECORDED');
 PERFORM set_config('exitbond.user_id',g.approved_by::text,true);PERFORM eb.audit(g.customer_id,'drill.isolated.completed',d.job_id::text,jsonb_build_object('dispatchId',did,'snapshotId',s.id,'result',signed->'report'->>'result','isolationEvidenceExternal',true));RETURN true;
END $$;
REVOKE ALL ON FUNCTION eb.authorize_drill_broker(uuid,text,integer),eb.complete_isolated_drill(uuid,text,jsonb,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.authorize_drill_broker(uuid,text,integer),eb.complete_isolated_drill(uuid,text,jsonb,boolean) TO exitbond_drill_broker;
CREATE FUNCTION eb.preserve_snapshot_recipients() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$BEGIN IF OLD.encryption_recipient_fingerprints IS DISTINCT FROM NEW.encryption_recipient_fingerprints THEN RAISE EXCEPTION 'Actual encryption recipient metadata is immutable';END IF;RETURN NEW;END $$;
CREATE TRIGGER preserve_snapshot_recipients BEFORE UPDATE ON snapshots FOR EACH ROW EXECUTE FUNCTION eb.preserve_snapshot_recipients();
-- Legacy/local drill consumers must not claim isolated jobs or recycle their longer grant lease.
CREATE OR REPLACE FUNCTION eb.pending_recovery_drills() RETURNS TABLE(id uuid,requested_by uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 UPDATE recovery_drill_jobs j SET state='CANCELLED',error_code='REQUESTER_AUTHORITY_REVOKED',lease_until=NULL,updated_at=now() FROM snapshots s WHERE s.id=j.snapshot_id AND j.state IN('QUEUED','RUNNING') AND NOT eb.recovery_operator(s.agreement_id,j.requested_by);
 UPDATE recovery_drill_jobs j SET state=CASE WHEN attempts>=3 THEN 'FAILED' ELSE 'QUEUED' END,error_code='WORKER_LEASE_EXPIRED',lease_until=NULL,updated_at=now() WHERE j.requested_grant_id IS NULL AND j.state='RUNNING' AND j.lease_until<now();
 RETURN QUERY SELECT j.id,j.requested_by FROM recovery_drill_jobs j WHERE j.requested_grant_id IS NULL AND j.state='QUEUED' ORDER BY j.created_at LIMIT 10;
END $$;
