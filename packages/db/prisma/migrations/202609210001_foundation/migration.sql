CREATE SCHEMA IF NOT EXISTS eb;
REVOKE ALL ON SCHEMA eb FROM PUBLIC;
CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), subject text UNIQUE NOT NULL, email text NOT NULL, disabled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE organizations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL CHECK(length(name) BETWEEN 2 AND 160), kind text NOT NULL CHECK(kind IN ('VENDOR','CUSTOMER')), created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), revision integer NOT NULL DEFAULT 1 CHECK(revision>0));
CREATE TABLE memberships (organization_id uuid REFERENCES organizations(id), user_id uuid REFERENCES users(id), role text NOT NULL CHECK(role IN ('vendor_owner','vendor_admin','vendor_operator','customer_owner','customer_member')), revoked_at timestamptz, PRIMARY KEY(organization_id,user_id));
CREATE INDEX memberships_user_idx ON memberships(user_id) WHERE revoked_at IS NULL;
CREATE FUNCTION eb.user_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('exitbond.user_id',true),'')::uuid $$;
CREATE FUNCTION eb.member(org uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=org AND m.user_id=eb.user_id() AND m.revoked_at IS NULL AND NOT u.disabled) $$;
CREATE FUNCTION eb.role(org uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT m.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=org AND m.user_id=eb.user_id() AND m.revoked_at IS NULL AND NOT u.disabled $$;
CREATE TABLE relationships (vendor_id uuid NOT NULL REFERENCES organizations(id), customer_id uuid NOT NULL REFERENCES organizations(id), created_by uuid NOT NULL REFERENCES users(id), state text NOT NULL DEFAULT 'PROPOSED' CHECK(state IN ('PROPOSED','ACCEPTED','CLOSED')), created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(vendor_id,customer_id), CHECK(vendor_id<>customer_id));
CREATE TABLE agreements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vendor_id uuid NOT NULL, customer_id uuid NOT NULL, service text NOT NULL, protected_account text NOT NULL,
 terms jsonb NOT NULL, terms_digest text NOT NULL CHECK(terms_digest ~ '^[a-f0-9]{64}$'), version integer NOT NULL DEFAULT 1 CHECK(version>0),
 acceptance text NOT NULL DEFAULT 'DRAFT' CHECK(acceptance IN ('DRAFT','ACCEPTED')), financial_status text NOT NULL DEFAULT 'UNFUNDED' CHECK(financial_status IN ('UNFUNDED','PENDING','FINALIZED')),
 reserve_cap numeric(78,0) NOT NULL CHECK(reserve_cap>0), finalized_allocation numeric(78,0) NOT NULL DEFAULT 0 CHECK(finalized_allocation>=0),
 recovery_status text NOT NULL DEFAULT 'NOT_RUN' CHECK(recovery_status IN ('NOT_RUN','HEALTHY','DEGRADED','STALE')),
 coverage_start timestamptz NOT NULL, coverage_end timestamptz NOT NULL, notice_deadline timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), revision integer NOT NULL DEFAULT 1,
 FOREIGN KEY(vendor_id,customer_id) REFERENCES relationships(vendor_id,customer_id), CHECK(coverage_start<coverage_end), CHECK(notice_deadline>=coverage_end),
 UNIQUE(vendor_id,customer_id,protected_account,version)
);
CREATE INDEX agreements_vendor_idx ON agreements(vendor_id,created_at,id);
CREATE INDEX agreements_customer_idx ON agreements(customer_id,created_at,id);
CREATE FUNCTION eb.agreement_access(agreement uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT EXISTS(SELECT 1 FROM agreements a WHERE a.id=agreement AND (eb.member(a.vendor_id) OR eb.member(a.customer_id))) $$;
CREATE TABLE acceptances (agreement_id uuid NOT NULL REFERENCES agreements(id), organization_id uuid NOT NULL REFERENCES organizations(id), user_id uuid NOT NULL REFERENCES users(id), terms_digest text NOT NULL, accepted_at timestamptz NOT NULL DEFAULT now(), auth_time timestamptz NOT NULL, identity_session text NOT NULL, PRIMARY KEY(agreement_id,organization_id));
CREATE FUNCTION eb.immutable_terms() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF (OLD.terms,OLD.terms_digest,OLD.version,OLD.vendor_id,OLD.customer_id,OLD.reserve_cap,OLD.coverage_start,OLD.coverage_end,OLD.notice_deadline,OLD.service,OLD.protected_account) IS DISTINCT FROM (NEW.terms,NEW.terms_digest,NEW.version,NEW.vendor_id,NEW.customer_id,NEW.reserve_cap,NEW.coverage_start,NEW.coverage_end,NEW.notice_deadline,NEW.service,NEW.protected_account) THEN RAISE EXCEPTION 'Agreement terms are immutable; create an explicitly accepted new version'; END IF; RETURN NEW; END $$;
CREATE TRIGGER immutable_terms BEFORE UPDATE ON agreements FOR EACH ROW EXECUTE FUNCTION eb.immutable_terms();
CREATE TABLE sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id), token_hash text UNIQUE NOT NULL, csrf_token text NOT NULL, idp_sid text NOT NULL, auth_time timestamptz NOT NULL, mfa boolean NOT NULL, user_agent text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, revoked_at timestamptz);
CREATE INDEX sessions_sid_idx ON sessions(idp_sid);
CREATE TABLE oidc_flows (state_hash text PRIMARY KEY, browser_hash text NOT NULL, nonce text NOT NULL, verifier text NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE api_keys (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id), user_id uuid NOT NULL REFERENCES users(id), name text NOT NULL, key_hash text NOT NULL UNIQUE, prefix text NOT NULL, scopes text[] NOT NULL CHECK(cardinality(scopes)>0), created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, revoked_at timestamptz, last_used_at timestamptz);
CREATE TABLE idempotency_records (user_id uuid NOT NULL REFERENCES users(id), route text NOT NULL, key text NOT NULL, payload_digest text NOT NULL, response jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,route,key));
CREATE TABLE recovery_jobs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), agreement_id uuid NOT NULL REFERENCES agreements(id), requested_by uuid NOT NULL REFERENCES users(id), state text NOT NULL DEFAULT 'QUEUED' CHECK(state IN ('QUEUED','RUNNING','SUCCEEDED','FAILED','BLOCKED','CANCELLED')), attempts integer NOT NULL DEFAULT 0, error_code text, lease_until timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX one_active_job ON recovery_jobs(agreement_id) WHERE state IN ('QUEUED','RUNNING');
CREATE TABLE snapshots (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), agreement_id uuid NOT NULL REFERENCES agreements(id), job_id uuid NOT NULL UNIQUE REFERENCES recovery_jobs(id), state text NOT NULL CHECK(state IN ('INCOMPLETE','EXPORTED','VERIFIED','FAILED','STALE','DELETED')), manifest_digest text, storage_key text, object_count integer CHECK(object_count>=0), report jsonb, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE outbox_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id), event_type text NOT NULL, aggregate_id uuid NOT NULL, payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), dispatched_at timestamptz, attempts integer NOT NULL DEFAULT 0);
CREATE INDEX outbox_pending_idx ON outbox_events(created_at) WHERE dispatched_at IS NULL;
CREATE TABLE inbox_events (event_id uuid NOT NULL REFERENCES outbox_events(id), consumer text NOT NULL, processed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(event_id,consumer));
CREATE TABLE audit_events (sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, organization_id uuid NOT NULL REFERENCES organizations(id), actor_id uuid REFERENCES users(id), action text NOT NULL, target_id text NOT NULL, details jsonb NOT NULL, occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(), previous_digest text NOT NULL, digest text NOT NULL);
CREATE INDEX audit_org_idx ON audit_events(organization_id,sequence);
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE FUNCTION eb.audit(org uuid, action_name text, target text, event_details jsonb) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE previous text; new_id bigint; moment timestamptz:=clock_timestamp();
BEGIN
 IF NOT eb.member(org) THEN RAISE EXCEPTION 'Unauthorized audit event'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(org::text, 0));
 SELECT digest INTO previous FROM audit_events WHERE organization_id=org ORDER BY sequence DESC LIMIT 1;
 previous:=coalesce(previous,repeat('0',64));
 INSERT INTO audit_events(organization_id,actor_id,action,target_id,details,occurred_at,previous_digest,digest)
 VALUES(org,eb.user_id(),action_name,target,event_details,moment,previous,encode(public.digest(convert_to(previous||org::text||eb.user_id()::text||action_name||target||event_details::text||moment::text,'UTF8'),'sha256'),'hex')) RETURNING sequence INTO new_id;
 RETURN new_id;
END $$;
CREATE TABLE support_cases (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid REFERENCES organizations(id), submitted_by uuid REFERENCES users(id), email text NOT NULL, subject text NOT NULL, message text NOT NULL, state text NOT NULL DEFAULT 'OPEN' CHECK(state IN ('OPEN','IN_PROGRESS','CLOSED')), created_at timestamptz NOT NULL DEFAULT now());

ALTER TABLE users ENABLE ROW LEVEL SECURITY; ALTER TABLE organizations ENABLE ROW LEVEL SECURITY; ALTER TABLE memberships ENABLE ROW LEVEL SECURITY; ALTER TABLE relationships ENABLE ROW LEVEL SECURITY; ALTER TABLE agreements ENABLE ROW LEVEL SECURITY; ALTER TABLE acceptances ENABLE ROW LEVEL SECURITY; ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY; ALTER TABLE idempotency_records ENABLE ROW LEVEL SECURITY; ALTER TABLE recovery_jobs ENABLE ROW LEVEL SECURITY; ALTER TABLE snapshots ENABLE ROW LEVEL SECURITY; ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY; ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY; ALTER TABLE support_cases ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_self ON users USING(id=eb.user_id());
CREATE POLICY organizations_read ON organizations FOR SELECT USING(eb.member(id) OR created_by=eb.user_id());
CREATE POLICY organizations_create ON organizations FOR INSERT WITH CHECK(created_by=eb.user_id());
CREATE POLICY memberships_read ON memberships FOR SELECT USING(user_id=eb.user_id() OR eb.member(organization_id));
CREATE POLICY memberships_create ON memberships FOR INSERT WITH CHECK(user_id=eb.user_id() AND EXISTS(SELECT 1 FROM organizations o WHERE o.id=organization_id AND o.created_by=eb.user_id() AND ((o.kind='VENDOR' AND role='vendor_owner') OR (o.kind='CUSTOMER' AND role='customer_owner'))));
CREATE POLICY relationships_read ON relationships FOR SELECT USING(eb.member(vendor_id) OR eb.member(customer_id));
CREATE POLICY relationships_create ON relationships FOR INSERT WITH CHECK(eb.role(vendor_id) IN ('vendor_owner','vendor_admin') AND created_by=eb.user_id());
CREATE POLICY relationships_change ON relationships FOR UPDATE USING(eb.role(customer_id)='customer_owner');
CREATE POLICY agreements_read ON agreements FOR SELECT USING(eb.member(vendor_id) OR eb.member(customer_id));
CREATE POLICY agreements_create ON agreements FOR INSERT WITH CHECK(eb.role(vendor_id) IN ('vendor_owner','vendor_admin'));
CREATE POLICY agreements_update ON agreements FOR UPDATE USING(eb.member(vendor_id) OR eb.member(customer_id));
CREATE POLICY acceptances_read ON acceptances FOR SELECT USING(eb.agreement_access(agreement_id));
CREATE POLICY acceptances_create ON acceptances FOR INSERT WITH CHECK(user_id=eb.user_id() AND eb.role(organization_id) IN ('vendor_owner','customer_owner') AND EXISTS(SELECT 1 FROM agreements a WHERE a.id=agreement_id AND (organization_id=a.vendor_id OR organization_id=a.customer_id) AND terms_digest=a.terms_digest));
CREATE POLICY keys_own ON api_keys USING(user_id=eb.user_id() AND eb.member(organization_id)) WITH CHECK(user_id=eb.user_id() AND eb.role(organization_id) IN ('vendor_owner','vendor_admin','customer_owner'));
CREATE POLICY idempotency_self ON idempotency_records USING(user_id=eb.user_id()) WITH CHECK(user_id=eb.user_id());
CREATE POLICY jobs_agreement ON recovery_jobs USING(eb.agreement_access(agreement_id)) WITH CHECK(eb.agreement_access(agreement_id));
CREATE POLICY snapshots_agreement ON snapshots USING(eb.agreement_access(agreement_id)) WITH CHECK(eb.agreement_access(agreement_id));
CREATE POLICY outbox_member ON outbox_events USING(eb.member(organization_id)) WITH CHECK(eb.member(organization_id));
CREATE POLICY audit_member ON audit_events FOR SELECT USING(eb.member(organization_id));
CREATE POLICY support_member ON support_cases USING(eb.member(organization_id)) WITH CHECK(submitted_by=eb.user_id() AND eb.member(organization_id));

CREATE FUNCTION eb.lookup_session(token text) RETURNS TABLE(session_id uuid,user_id uuid,csrf_token text,idp_sid text,auth_time timestamptz,mfa boolean) LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT s.id,s.user_id,s.csrf_token,s.idp_sid,s.auth_time,s.mfa FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=token AND s.revoked_at IS NULL AND s.expires_at>now() AND NOT u.disabled $$;
CREATE FUNCTION eb.lookup_key(token text) RETURNS TABLE(key_id uuid,user_id uuid,organization_id uuid,scopes text[]) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN RETURN QUERY UPDATE api_keys k SET last_used_at=now() FROM users u,memberships m WHERE k.key_hash=token AND u.id=k.user_id AND NOT u.disabled AND k.revoked_at IS NULL AND k.expires_at>now() AND m.organization_id=k.organization_id AND m.user_id=k.user_id AND m.revoked_at IS NULL RETURNING k.id,k.user_id,k.organization_id,k.scopes; END $$;
CREATE FUNCTION eb.save_oidc_flow(state text,browser text,nonce_value text,verifier_value text) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ INSERT INTO oidc_flows VALUES(state,browser,nonce_value,verifier_value,now()+interval '10 minutes') $$;
CREATE FUNCTION eb.consume_oidc_flow(state text,browser text) RETURNS TABLE(nonce text,verifier text) LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DELETE FROM oidc_flows f WHERE f.state_hash=state AND f.browser_hash=browser AND f.expires_at>now() RETURNING f.nonce,f.verifier $$;
CREATE FUNCTION eb.establish_session(subject_value text,email_value text,token text,csrf text,sid text,authentication_time timestamptz,mfa_value boolean,agent text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE uid uuid; BEGIN INSERT INTO users(subject,email) VALUES(subject_value,email_value) ON CONFLICT(subject) DO UPDATE SET email=excluded.email WHERE NOT users.disabled RETURNING id INTO uid; IF uid IS NULL THEN RAISE EXCEPTION 'Account disabled'; END IF; INSERT INTO sessions(user_id,token_hash,csrf_token,idp_sid,auth_time,mfa,user_agent,expires_at) VALUES(uid,token,csrf,sid,authentication_time,mfa_value,left(agent,300),now()+interval '8 hours'); RETURN uid; END $$;
CREATE FUNCTION eb.revoke_session(session uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ UPDATE sessions SET revoked_at=now() WHERE id=session AND user_id=eb.user_id() $$;
CREATE FUNCTION eb.revoke_idp_session(sid text) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ UPDATE sessions SET revoked_at=now() WHERE idp_sid=sid $$;
CREATE FUNCTION eb.list_sessions() RETURNS TABLE(id uuid,user_agent text,created_at timestamptz,expires_at timestamptz,revoked_at timestamptz) LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT id,user_agent,created_at,expires_at,revoked_at FROM sessions WHERE user_id=eb.user_id() ORDER BY created_at DESC LIMIT 100 $$;
CREATE FUNCTION eb.public_contact(email_value text,subject_value text,message_value text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE case_id uuid; BEGIN INSERT INTO support_cases(email,subject,message) VALUES(email_value,subject_value,message_value) RETURNING id INTO case_id; RETURN case_id; END $$;
CREATE FUNCTION eb.pending_outbox() RETURNS SETOF outbox_events LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT * FROM outbox_events WHERE dispatched_at IS NULL OR (event_type='recovery.requested.v1' AND EXISTS(SELECT 1 FROM recovery_jobs j WHERE j.id=aggregate_id AND j.state='QUEUED')) ORDER BY created_at LIMIT 100 $$;
CREATE FUNCTION eb.mark_dispatched(event uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ UPDATE outbox_events SET dispatched_at=now(),attempts=attempts+1 WHERE id=event $$;
CREATE FUNCTION eb.job_principal(job uuid) RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT requested_by FROM recovery_jobs WHERE id=job $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eb FROM PUBLIC;
GRANT USAGE ON SCHEMA public,eb TO exitbond_app,exitbond_worker;
GRANT SELECT ON users,organizations,memberships,relationships,agreements,acceptances,api_keys,idempotency_records,recovery_jobs,snapshots,outbox_events,audit_events,support_cases TO exitbond_app,exitbond_worker;
GRANT INSERT ON organizations,memberships,relationships,agreements,acceptances,api_keys,idempotency_records,recovery_jobs,outbox_events,support_cases TO exitbond_app;
GRANT UPDATE(state) ON relationships TO exitbond_app;
GRANT UPDATE(acceptance,revision) ON agreements TO exitbond_app;
GRANT UPDATE(revoked_at) ON api_keys TO exitbond_app;
GRANT UPDATE(state,updated_at) ON recovery_jobs TO exitbond_app;
GRANT UPDATE(state,attempts,error_code,lease_until,updated_at) ON recovery_jobs TO exitbond_worker;
GRANT UPDATE(recovery_status,revision) ON agreements TO exitbond_worker;
GRANT INSERT,UPDATE ON snapshots TO exitbond_worker;
GRANT EXECUTE ON FUNCTION eb.user_id(),eb.member(uuid),eb.role(uuid),eb.agreement_access(uuid),eb.audit(uuid,text,text,jsonb) TO exitbond_app,exitbond_worker;
GRANT EXECUTE ON FUNCTION eb.lookup_session(text),eb.lookup_key(text),eb.save_oidc_flow(text,text,text,text),eb.consume_oidc_flow(text,text),eb.establish_session(text,text,text,text,text,timestamptz,boolean,text),eb.revoke_session(uuid),eb.revoke_idp_session(text),eb.list_sessions(),eb.public_contact(text,text,text) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.pending_outbox(),eb.mark_dispatched(uuid),eb.job_principal(uuid) TO exitbond_worker;
