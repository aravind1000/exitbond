-- Controlled appointment records are deliberately empty. Only audited onboarding by the separate migration/security role may provision them.
CREATE TABLE adjudicators(user_id uuid PRIMARY KEY REFERENCES users(id),review_reference text NOT NULL CHECK(length(review_reference)>10),conflict_checked_at timestamptz NOT NULL,valid_until timestamptz NOT NULL,revoked_at timestamptz,CHECK(valid_until>conflict_checked_at));
CREATE TABLE migration_providers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text NOT NULL CHECK(length(name) BETWEEN 2 AND 160),review_reference text NOT NULL CHECK(length(review_reference)>10),approved_at timestamptz NOT NULL,valid_until timestamptz NOT NULL,revoked_at timestamptz,CHECK(valid_until>approved_at));
CREATE TABLE migration_provider_members(provider_id uuid REFERENCES migration_providers(id),user_id uuid REFERENCES users(id),revoked_at timestamptz,PRIMARY KEY(provider_id,user_id));
CREATE FUNCTION eb.adjudicator_current(actor uuid,agreement uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM adjudicators r JOIN users u ON u.id=r.user_id JOIN agreements a ON a.id=agreement WHERE r.user_id=actor AND NOT u.disabled AND r.revoked_at IS NULL AND r.valid_until>now() AND NOT EXISTS(SELECT 1 FROM memberships m WHERE m.user_id=actor AND m.organization_id IN(a.vendor_id,a.customer_id) AND m.revoked_at IS NULL)) $$;
CREATE FUNCTION eb.provider_member(provider uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM migration_provider_members m JOIN users u ON u.id=m.user_id JOIN migration_providers p ON p.id=m.provider_id WHERE p.id=provider AND m.user_id=eb.user_id() AND NOT u.disabled AND m.revoked_at IS NULL AND p.revoked_at IS NULL AND p.valid_until>now()) $$;
CREATE TABLE claims(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),agreement_id uuid NOT NULL REFERENCES agreements(id),onchain_id text NOT NULL UNIQUE CHECK(onchain_id ~ '^0x[0-9a-f]{64}$'),created_by uuid NOT NULL REFERENCES users(id),policy jsonb NOT NULL,case_data jsonb NOT NULL,notice_salt bytea NOT NULL CHECK(octet_length(notice_salt)=32),notice_commitment text CHECK(notice_commitment ~ '^0x[0-9a-f]{64}$'),
 state text GENERATED ALWAYS AS(case_data->>'state') STORED NOT NULL CHECK(state IN('DRAFT','SUBMITTED','CURE','REVIEW','PROPOSED','DECIDED','APPEALED','FINAL','WITHDRAWN')),
 settlement text GENERATED ALWAYS AS(case_data->>'settlement') STORED NOT NULL CHECK(settlement IN('NONE','NOTICE_PENDING','ENCUMBERED','CREDIT_PENDING','CREDIT_FINALIZED','WITHDRAWAL_PENDING','PAID','REVERTED')),
 revision integer GENERATED ALWAYS AS((case_data->>'revision')::integer) STORED NOT NULL CHECK(revision>0),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(case_data->>'id'=id::text AND case_data->>'agreementId'=agreement_id::text)
);
CREATE UNIQUE INDEX one_open_claim ON claims(agreement_id) WHERE state<>'WITHDRAWN' AND NOT(state='FINAL' AND settlement IN('CREDIT_FINALIZED','PAID'));
CREATE FUNCTION eb.claim_access(target uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM claims c WHERE c.id=target AND (eb.agreement_access(c.agreement_id) OR (eb.user_id()::text IN(c.policy->>'reviewer',c.policy->>'backupReviewer',c.policy->>'decisionApprover') AND eb.adjudicator_current(eb.user_id(),c.agreement_id)))) $$;
CREATE FUNCTION eb.claim_observations(target uuid) RETURNS TABLE(event_key text,name text,event_values jsonb,transaction_hash text,block_number text,block_timestamp text,finality text,canonical boolean) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT e.event_key,e.name,e.event_values,e.transaction_hash,e.block_number::text,b.timestamp::text,b.finality,e.canonical AND b.canonical FROM claims c JOIN chain_events e ON e.agreement_id=c.agreement_id JOIN chain_blocks b ON b.chain_id=e.chain_id AND b.contract=e.contract AND b.hash=e.block_hash WHERE c.id=target AND eb.claim_access(target) AND (e.event_values->>'claimId'=c.onchain_id OR e.name='PayoutWithdrawn') ORDER BY e.block_number,e.log_index $$;
CREATE FUNCTION eb.claim_settlement_binding(target uuid) RETURNS TABLE(chain_id integer,contract text,onchain_agreement text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT b.chain_id,b.contract,b.onchain_agreement FROM claims c JOIN escrow_bindings b ON b.agreement_id=c.agreement_id AND b.terms_digest=c.policy->>'termsDigest' WHERE c.id=target AND eb.claim_access(target) $$;
CREATE FUNCTION eb.claim_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE event_exists boolean;
BEGIN
 IF TG_OP='UPDATE' AND ((OLD.id,OLD.agreement_id,OLD.onchain_id,OLD.created_by,OLD.policy,OLD.notice_salt) IS DISTINCT FROM (NEW.id,NEW.agreement_id,NEW.onchain_id,NEW.created_by,NEW.policy,NEW.notice_salt) OR (OLD.notice_commitment IS NOT NULL AND OLD.notice_commitment IS DISTINCT FROM NEW.notice_commitment) OR (NEW.case_data->>'revision')::integer<>(OLD.case_data->>'revision')::integer+1) THEN RAISE EXCEPTION 'Immutable claim identity or revision conflict'; END IF;
 IF coalesce(NEW.case_data->>'id','')<>NEW.id::text OR coalesce(NEW.case_data->>'agreementId','')<>NEW.agreement_id::text THEN RAISE EXCEPTION 'Invalid claim identity'; END IF;
 IF NEW.case_data->>'settlement' IN('ENCUMBERED','CREDIT_FINALIZED','WITHDRAWAL_PENDING','PAID') THEN
  SELECT EXISTS(SELECT 1 FROM chain_events e JOIN chain_blocks b ON b.chain_id=e.chain_id AND b.contract=e.contract AND b.hash=e.block_hash WHERE e.agreement_id=NEW.agreement_id AND e.canonical AND b.canonical AND e.name='Notice' AND e.event_values->>'claimId'=NEW.onchain_id AND e.transaction_hash=NEW.case_data->>'noticeTransaction' AND (e.event_values->>'encumbered')::numeric=(NEW.case_data->>'encumberedUnits')::numeric AND b.timestamp*1000=(NEW.case_data->>'noticeAt')::numeric) INTO event_exists;
  IF NOT event_exists THEN RAISE EXCEPTION 'Canonical claim notice required'; END IF;
 END IF;
 IF NEW.case_data->>'settlement' IN('CREDIT_FINALIZED','WITHDRAWAL_PENDING','PAID') THEN
  SELECT EXISTS(SELECT 1 FROM chain_events e JOIN chain_blocks b ON b.chain_id=e.chain_id AND b.contract=e.contract AND b.hash=e.block_hash WHERE e.agreement_id=NEW.agreement_id AND e.canonical AND b.canonical AND b.finality='FINALIZED' AND e.name='Credited' AND e.event_values->>'claimId'=NEW.onchain_id AND e.event_values->>'payout'=NEW.case_data#>>'{decision,amountUnits}') INTO event_exists;
  IF NOT event_exists THEN RAISE EXCEPTION 'Finalized exact claim credit required'; END IF;
 END IF;
 IF NEW.case_data->>'settlement'='PAID' THEN
  SELECT EXISTS(SELECT 1 FROM chain_events e JOIN chain_blocks b ON b.chain_id=e.chain_id AND b.contract=e.contract AND b.hash=e.block_hash WHERE e.agreement_id=NEW.agreement_id AND e.canonical AND b.canonical AND b.finality='FINALIZED' AND e.name='PayoutWithdrawn' AND e.transaction_hash=NEW.case_data->>'payoutTransaction' AND e.event_values->>'amount'=NEW.case_data->>'paidUnits') INTO event_exists;
  IF NOT event_exists THEN RAISE EXCEPTION 'Finalized exact payout required'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER claim_guard BEFORE INSERT OR UPDATE ON claims FOR EACH ROW EXECUTE FUNCTION eb.claim_guard();
CREATE TABLE claim_evidence(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),claim_id uuid NOT NULL REFERENCES claims(id),uploaded_by uuid NOT NULL REFERENCES users(id),digest text NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'),content_type text NOT NULL CHECK(content_type IN('text/plain','application/pdf','image/png','image/jpeg')),byte_size integer NOT NULL CHECK(byte_size BETWEEN 1 AND 65536),envelope jsonb NOT NULL,scan_state text NOT NULL CHECK(scan_state IN('CLEAN','QUARANTINED','REJECTED')),scanner_reference text NOT NULL,previous_version uuid REFERENCES claim_evidence(id),created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE claim_history(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,claim_id uuid NOT NULL REFERENCES claims(id),actor_id uuid NOT NULL REFERENCES users(id),action text NOT NULL,prior_revision integer NOT NULL,details jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE FUNCTION eb.claim_history_append(target uuid,action_value text,prior integer,details_value jsonb) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ INSERT INTO claim_history(claim_id,actor_id,action,prior_revision,details) SELECT target,eb.user_id(),action_value,prior,details_value WHERE eb.claim_access(target) $$;
CREATE TABLE migration_requests(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),claim_id uuid NOT NULL REFERENCES claims(id),customer_id uuid NOT NULL REFERENCES organizations(id),provider_id uuid REFERENCES migration_providers(id),request_data jsonb NOT NULL,reviewer_id uuid NOT NULL REFERENCES users(id),approver_id uuid NOT NULL REFERENCES users(id),created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),revision integer GENERATED ALWAYS AS((request_data->>'revision')::integer) STORED NOT NULL CHECK(revision>0),state text GENERATED ALWAYS AS(request_data->>'state') STORED NOT NULL CHECK(state IN('REQUESTED','NOMINATED','ACCESS_GRANTED','PROPOSED','ACCEPTED','DELIVERED','DISPUTED','REVIEWED','PAYMENT_AUTHORIZED','PAID','CANCELLED')),CHECK(reviewer_id<>approver_id));
CREATE UNIQUE INDEX one_migration_per_claim ON migration_requests(claim_id) WHERE state<>'CANCELLED';
CREATE FUNCTION eb.migration_access(target uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM migration_requests m JOIN claims c ON c.id=m.claim_id WHERE m.id=target AND (eb.member(m.customer_id) OR (m.provider_id IS NOT NULL AND eb.provider_member(m.provider_id)) OR (eb.user_id() IN(m.reviewer_id,m.approver_id) AND eb.adjudicator_current(eb.user_id(),c.agreement_id)))) $$;
CREATE FUNCTION eb.migration_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF TG_OP='UPDATE' AND ((OLD.id,OLD.claim_id,OLD.customer_id,OLD.reviewer_id,OLD.approver_id,OLD.created_by) IS DISTINCT FROM (NEW.id,NEW.claim_id,NEW.customer_id,NEW.reviewer_id,NEW.approver_id,NEW.created_by) OR (NEW.request_data->>'revision')::integer<>(OLD.request_data->>'revision')::integer+1 OR OLD.request_data->'approvedBudgetUnits' IS DISTINCT FROM NEW.request_data->'approvedBudgetUnits' OR OLD.request_data->'allowedObjectIds' IS DISTINCT FROM NEW.request_data->'allowedObjectIds') THEN RAISE EXCEPTION 'Immutable migration identity budget or revision'; END IF;
 IF coalesce(NEW.request_data->>'id','')<>NEW.id::text OR coalesce(NEW.request_data->>'claimId','')<>NEW.claim_id::text OR coalesce(NEW.request_data->>'customerId','')<>NEW.customer_id::text OR coalesce(NEW.request_data->>'providerId','')<>coalesce(NEW.provider_id::text,'') THEN RAISE EXCEPTION 'Invalid migration identity'; END IF;
 IF NEW.request_data->>'state'='PAID' THEN RAISE EXCEPTION 'Provider payment indexing is not configured; no false paid state permitted'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER migration_guard BEFORE INSERT OR UPDATE ON migration_requests FOR EACH ROW EXECUTE FUNCTION eb.migration_guard();
CREATE TABLE migration_history(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,migration_id uuid NOT NULL REFERENCES migration_requests(id),actor_id uuid NOT NULL REFERENCES users(id),action text NOT NULL,prior_revision integer NOT NULL,details jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE FUNCTION eb.migration_history_append(target uuid,action_value text,prior integer,details_value jsonb) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ INSERT INTO migration_history(migration_id,actor_id,action,prior_revision,details) SELECT target,eb.user_id(),action_value,prior,details_value WHERE eb.migration_access(target) $$;
ALTER TABLE adjudicators ENABLE ROW LEVEL SECURITY;ALTER TABLE migration_providers ENABLE ROW LEVEL SECURITY;ALTER TABLE migration_provider_members ENABLE ROW LEVEL SECURITY;ALTER TABLE claims ENABLE ROW LEVEL SECURITY;ALTER TABLE claim_evidence ENABLE ROW LEVEL SECURITY;ALTER TABLE claim_history ENABLE ROW LEVEL SECURITY;ALTER TABLE migration_requests ENABLE ROW LEVEL SECURITY;ALTER TABLE migration_history ENABLE ROW LEVEL SECURITY;
CREATE POLICY provider_directory ON migration_providers FOR SELECT TO exitbond_app USING(eb.user_id() IS NOT NULL AND revoked_at IS NULL AND valid_until>now());
CREATE POLICY claims_read ON claims FOR SELECT TO exitbond_app USING(eb.claim_access(id));
CREATE POLICY claims_create ON claims FOR INSERT TO exitbond_app WITH CHECK(created_by=eb.user_id() AND EXISTS(SELECT 1 FROM agreements a WHERE a.id=agreement_id AND eb.role(a.customer_id)='customer_owner'));
CREATE POLICY claims_update ON claims FOR UPDATE TO exitbond_app USING(eb.claim_access(id)) WITH CHECK(eb.claim_access(id));
CREATE POLICY evidence_read ON claim_evidence FOR SELECT TO exitbond_app USING(eb.claim_access(claim_id));
CREATE POLICY evidence_create ON claim_evidence FOR INSERT TO exitbond_app WITH CHECK(uploaded_by=eb.user_id() AND eb.claim_access(claim_id));
CREATE POLICY claim_history_read ON claim_history FOR SELECT TO exitbond_app USING(eb.claim_access(claim_id));
CREATE POLICY migration_read ON migration_requests FOR SELECT TO exitbond_app USING(eb.migration_access(id));
CREATE POLICY migration_create ON migration_requests FOR INSERT TO exitbond_app WITH CHECK(created_by=eb.user_id() AND eb.role(customer_id)='customer_owner' AND eb.claim_access(claim_id));
CREATE POLICY migration_update ON migration_requests FOR UPDATE TO exitbond_app USING(eb.migration_access(id)) WITH CHECK(eb.migration_access(id));
CREATE POLICY migration_history_read ON migration_history FOR SELECT TO exitbond_app USING(eb.migration_access(migration_id));
GRANT SELECT(id,name) ON migration_providers TO exitbond_app;
GRANT SELECT ON claims,claim_evidence,claim_history,migration_requests,migration_history TO exitbond_app;
GRANT INSERT ON claims,claim_evidence,migration_requests TO exitbond_app;
GRANT UPDATE(case_data,notice_commitment,updated_at) ON claims TO exitbond_app;
GRANT UPDATE(request_data,provider_id,updated_at) ON migration_requests TO exitbond_app;
REVOKE ALL ON FUNCTION eb.adjudicator_current(uuid,uuid),eb.provider_member(uuid),eb.claim_access(uuid),eb.claim_observations(uuid),eb.claim_settlement_binding(uuid),eb.claim_guard(),eb.claim_history_append(uuid,text,integer,jsonb),eb.migration_access(uuid),eb.migration_guard(),eb.migration_history_append(uuid,text,integer,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.adjudicator_current(uuid,uuid),eb.provider_member(uuid),eb.claim_access(uuid),eb.claim_observations(uuid),eb.claim_settlement_binding(uuid),eb.claim_history_append(uuid,text,integer,jsonb),eb.migration_access(uuid),eb.migration_history_append(uuid,text,integer,jsonb) TO exitbond_app;
