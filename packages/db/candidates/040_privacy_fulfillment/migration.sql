-- INACTIVE forward candidate. Apply only through a separately reviewed schema/runtime rollout.
-- No initial operator grants, legal approvals, retention periods or deletion authority are seeded.
ALTER TABLE privacy_requests ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0);
ALTER TABLE privacy_requests ADD COLUMN reviewed_at timestamptz;
ALTER TABLE legal_holds ADD COLUMN release_reference text;
ALTER TABLE legal_holds ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0);
ALTER TABLE legal_holds ADD CONSTRAINT legal_hold_release_pair CHECK((released_by IS NULL)=(released_at IS NULL));
CREATE INDEX legal_holds_current_organization ON legal_holds(organization_id) WHERE released_at IS NULL;
CREATE TABLE privacy_request_reviews(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),request_id uuid NOT NULL REFERENCES privacy_requests(id),
  actor_id uuid NOT NULL REFERENCES users(id),prior_revision integer NOT NULL,revision integer NOT NULL,
  state text NOT NULL CHECK(state IN('UNDER_REVIEW','HELD','WITHDRAWN')),
  review_reference text NOT NULL CHECK(length(review_reference) BETWEEN 10 AND 300),
  blockers text[] NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(request_id,revision),CHECK(revision=prior_revision+1)
);
ALTER TABLE privacy_request_reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY privacy_reviews_read ON privacy_request_reviews FOR SELECT TO exitbond_app USING(
  eb.platform_operator('platform_security') OR EXISTS(SELECT 1 FROM privacy_requests r WHERE r.id=request_id AND r.requested_by=eb.user_id() AND eb.member(r.organization_id))
);
CREATE POLICY privacy_security_read ON privacy_requests FOR SELECT TO exitbond_app USING(eb.platform_operator('platform_security'));
GRANT SELECT ON privacy_request_reviews TO exitbond_app;

CREATE FUNCTION eb.privacy_session(sid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT session_user='exitbond_app' AND EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
 WHERE s.id=sid AND s.user_id=eb.user_id() AND NOT u.disabled AND s.revoked_at IS NULL AND s.expires_at>now()
 AND s.mfa AND s.assurance_policy='OIDC_ACR2_V1' AND s.auth_time<=now() AND s.auth_time>=now()-interval '10 minutes')
$$;
CREATE FUNCTION eb.privacy_hold_lock(org uuid) RETURNS void LANGUAGE sql SET search_path=public,pg_temp AS $$
 SELECT pg_advisory_xact_lock(hashtextextended('privacy-hold:'||org::text,0))
$$;
CREATE FUNCTION eb.audit_account_export(sid uuid,section_value text,after_id uuid,item_count integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF NOT eb.privacy_session(sid) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Current account and fresh MFA required';END IF;
 IF section_value IS NULL OR section_value NOT IN('profile','memberships','apiKeys','sessions','preferences','privacyRequests','notifications','deletionRequests') OR item_count IS NULL OR item_count NOT BETWEEN 0 AND 100 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid bounded account export summary';END IF;
 INSERT INTO security_events(actor_id,action,details) VALUES(eb.user_id(),'privacy.account_export_access',jsonb_build_object('section',section_value,'afterId',after_id,'returnedCount',item_count));
END $$;
CREATE FUNCTION eb.place_legal_hold(org uuid,reference_value text,reason_value text,sid uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE hold_id uuid;
BEGIN
 PERFORM eb.privacy_hold_lock(org);
 IF NOT eb.privacy_session(sid) OR NOT eb.platform_operator('platform_security') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Current security operator and fresh MFA required';END IF;
 IF NOT EXISTS(SELECT 1 FROM organizations WHERE id=org) OR reference_value IS NULL OR length(btrim(reference_value)) NOT BETWEEN 10 AND 300 OR reason_value IS NULL OR length(btrim(reason_value)) NOT BETWEEN 20 AND 1000 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Valid organization and actual hold authority reference required';END IF;
 INSERT INTO legal_holds(organization_id,reference,reason,placed_by) VALUES(org,reference_value,reason_value,eb.user_id()) RETURNING id INTO hold_id;
 INSERT INTO security_events(actor_id,action,details) VALUES(eb.user_id(),'privacy.legal_hold_placed',jsonb_build_object('organizationId',org,'holdId',hold_id));
 RETURN hold_id;
END $$;
CREATE FUNCTION eb.release_legal_hold(target uuid,expected_revision integer,reference_value text,sid uuid) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE h legal_holds;
BEGIN
 SELECT * INTO h FROM legal_holds WHERE id=target;
 IF h.id IS NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Hold unavailable';END IF;
 PERFORM eb.privacy_hold_lock(h.organization_id);
 IF NOT eb.privacy_session(sid) OR NOT eb.platform_operator('platform_security') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Current security operator and fresh MFA required';END IF;
 SELECT * INTO h FROM legal_holds WHERE id=target FOR UPDATE;
 IF h.revision IS DISTINCT FROM expected_revision OR h.released_at IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='Hold revision changed';END IF;
 IF reference_value IS NULL OR length(btrim(reference_value)) NOT BETWEEN 10 AND 300 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Actual release authority reference required';END IF;
 UPDATE legal_holds SET released_by=eb.user_id(),released_at=now(),release_reference=reference_value,revision=revision+1 WHERE id=target;
 INSERT INTO security_events(actor_id,action,details) VALUES(eb.user_id(),'privacy.legal_hold_released',jsonb_build_object('organizationId',h.organization_id,'holdId',target,'revision',h.revision+1));
 RETURN h.revision+1;
END $$;

-- Also fences the existing034 tombstone function; no applied migration is rewritten.
-- A hold and a tombstone serialize on both parties' ordered organization locks.
CREATE FUNCTION eb.snapshot_organization_hold_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE a agreements;org uuid;
BEGIN
 IF NEW.state='DELETED' AND OLD.state IS DISTINCT FROM 'DELETED' THEN
  SELECT * INTO a FROM agreements WHERE id=NEW.agreement_id;
  FOR org IN SELECT id FROM organizations WHERE id IN(a.vendor_id,a.customer_id) ORDER BY id LOOP PERFORM eb.privacy_hold_lock(org);END LOOP;
  IF EXISTS(SELECT 1 FROM legal_holds WHERE organization_id IN(a.vendor_id,a.customer_id) AND released_at IS NULL) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Organization legal hold protects snapshot';END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER snapshot_organization_legal_hold BEFORE UPDATE OF state ON snapshots FOR EACH ROW EXECUTE FUNCTION eb.snapshot_organization_hold_guard();

CREATE FUNCTION eb.privacy_blockers(org uuid,request_kind text) RETURNS text[] LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE result text[]:=ARRAY[]::text[];
BEGIN
 IF NOT eb.platform_operator('platform_security') AND eb.role(org) IS DISTINCT FROM 'vendor_owner' AND eb.role(org) IS DISTINCT FROM 'customer_owner' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Privacy review authority required';END IF;
 IF request_kind NOT IN('DATA_EXPORT','DELETION_REVIEW','OFFBOARDING') OR request_kind IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Unknown request kind';END IF;
 IF request_kind='DATA_EXPORT' THEN RETURN ARRAY['COMPLETE_REVIEWED_EXPORT_NOT_IMPLEMENTED','CUSTOMER_DELIVERY_RECEIPT_REQUIRED'];END IF;
 result:=array_append(result,'APPROVED_RECORD_CLASS_RETENTION_POLICY_REQUIRED');
 IF EXISTS(SELECT 1 FROM legal_holds WHERE organization_id=org AND released_at IS NULL) THEN result:=array_append(result,'ACTIVE_LEGAL_HOLD');END IF;
 IF EXISTS(SELECT 1 FROM agreements a WHERE org IN(a.vendor_id,a.customer_id) AND (a.notice_deadline>=now() OR a.acceptance='ACCEPTED' OR a.finalized_allocation>0 OR a.financial_status<>'UNFUNDED' OR EXISTS(SELECT 1 FROM escrow_bindings b WHERE b.agreement_id=a.id))) THEN result:=array_append(result,'AGREEMENT_OR_FINANCIAL_CLEARANCE_REQUIRED');END IF;
 IF EXISTS(SELECT 1 FROM claims c JOIN agreements a ON a.id=c.agreement_id WHERE org IN(a.vendor_id,a.customer_id) AND c.state<>'WITHDRAWN') THEN result:=array_append(result,'CLAIM_RECORDS_REQUIRE_RETENTION');END IF;
 IF EXISTS(SELECT 1 FROM migration_requests m JOIN claims c ON c.id=m.claim_id JOIN agreements a ON a.id=c.agreement_id WHERE org IN(a.vendor_id,a.customer_id) AND m.state NOT IN('PAID','CANCELLED')) THEN result:=array_append(result,'UNRESOLVED_MIGRATION');END IF;
 IF EXISTS(SELECT 1 FROM snapshots s JOIN agreements a ON a.id=s.agreement_id JOIN snapshot_retention r ON r.snapshot_id=s.id WHERE org IN(a.vendor_id,a.customer_id) AND (r.retain_until>=now() OR r.immutable_until>=now())) THEN result:=array_append(result,'ARTIFACT_RETENTION_NOT_ELAPSED');END IF;
 IF request_kind='OFFBOARDING' THEN result:=result||ARRAY['CUSTOMER_HANDOFF_RECEIPT_REQUIRED','SCOPED_REVOCATION_ORCHESTRATION_REQUIRED','EXTERNAL_STORAGE_REVOCATION_CUSTOMER_CONTROLLED'];END IF;
 RETURN result;
END $$;
CREATE FUNCTION eb.review_privacy_request(target uuid,expected_revision integer,next_state text,reference_value text,sid uuid) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE r privacy_requests;next_revision integer;blockers_value text[];
BEGIN
 SELECT * INTO r FROM privacy_requests WHERE id=target;
 IF r.id IS NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Privacy request unavailable';END IF;
 PERFORM eb.privacy_hold_lock(r.organization_id);
 IF NOT eb.privacy_session(sid) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Fresh MFA required';END IF;
 SELECT * INTO r FROM privacy_requests WHERE id=target FOR UPDATE;
 IF next_state='WITHDRAWN' THEN
  IF r.requested_by<>eb.user_id() OR NOT eb.member(r.organization_id) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Current requester membership required';END IF;
 ELSE
  IF NOT eb.platform_operator('platform_security') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Current security operator required';END IF;
 END IF;
 IF r.revision IS DISTINCT FROM expected_revision OR r.state IN('WITHDRAWN','FULFILLED') THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='Request revision changed';END IF;
 IF reference_value IS NULL OR length(btrim(reference_value)) NOT BETWEEN 10 AND 300 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Review reference required';END IF;
 IF next_state='WITHDRAWN' THEN
  blockers_value:=ARRAY[]::text[];
 ELSE
  IF next_state NOT IN('UNDER_REVIEW','HELD') OR next_state IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Review cannot fulfill export, deletion or offboarding';END IF;
  blockers_value:=eb.privacy_blockers(r.organization_id,r.kind);
  IF next_state='UNDER_REVIEW' AND 'ACTIVE_LEGAL_HOLD'=ANY(blockers_value) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Active legal hold requires HELD';END IF;
 END IF;
 next_revision:=r.revision+1;
 UPDATE privacy_requests SET state=next_state,revision=next_revision,reviewed_at=now() WHERE id=target;
 INSERT INTO privacy_request_reviews(request_id,actor_id,prior_revision,revision,state,review_reference,blockers) VALUES(target,eb.user_id(),r.revision,next_revision,next_state,reference_value,blockers_value);
 INSERT INTO security_events(actor_id,action,details) VALUES(eb.user_id(),'privacy.request_reviewed',jsonb_build_object('organizationId',r.organization_id,'requestId',target,'state',next_state,'revision',next_revision));
 RETURN next_revision;
END $$;
REVOKE ALL ON FUNCTION eb.privacy_session(uuid),eb.privacy_hold_lock(uuid),eb.audit_account_export(uuid,text,uuid,integer),eb.place_legal_hold(uuid,text,text,uuid),eb.release_legal_hold(uuid,integer,text,uuid),eb.snapshot_organization_hold_guard(),eb.privacy_blockers(uuid,text),eb.review_privacy_request(uuid,integer,text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.audit_account_export(uuid,text,uuid,integer),eb.place_legal_hold(uuid,text,text,uuid),eb.release_legal_hold(uuid,integer,text,uuid),eb.privacy_blockers(uuid,text),eb.review_privacy_request(uuid,integer,text,text,uuid) TO exitbond_app;
