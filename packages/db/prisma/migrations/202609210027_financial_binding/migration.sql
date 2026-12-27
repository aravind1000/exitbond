-- FREEZE/READY 2026-09-21: rollback-only SQL/DDL preflight passed on isolated55440.
-- Expands network metadata without provisioning any production approval or operator.
ALTER TABLE escrow_deployments DROP CONSTRAINT escrow_deployments_chain_id_check;
ALTER TABLE escrow_deployments DROP CONSTRAINT escrow_deployments_token_check;
ALTER TABLE escrow_deployments ADD COLUMN environment text NOT NULL DEFAULT 'BASE_SEPOLIA_EXTERNAL' CHECK(environment IN('LOCAL_SIMULATION','BASE_SEPOLIA_EXTERNAL','BASE_MAINNET'));
ALTER TABLE escrow_deployments ADD CONSTRAINT deployment_network_asset CHECK((chain_id=31337 AND environment='LOCAL_SIMULATION' AND token ~ '^0x[0-9a-f]{40}$' AND review_reference LIKE 'LOCAL_FIXTURE:%') OR (chain_id=84532 AND environment='BASE_SEPOLIA_EXTERNAL' AND token='0x036cbd53842c5426634e7929541ec2318f3dcf7e') OR (chain_id=8453 AND environment='BASE_MAINNET' AND token='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'));
ALTER TABLE settlement_checks DROP CONSTRAINT settlement_checks_chain_id_check;
ALTER TABLE settlement_checks ADD CONSTRAINT settlement_checks_chain_id_check CHECK(chain_id IN(31337,84532,8453));

CREATE FUNCTION eb.financial_seat(target uuid,seat text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM agreements a WHERE a.id=target AND CASE seat
  WHEN 'VENDOR' THEN eb.role(a.vendor_id)='vendor_owner'
  WHEN 'CUSTOMER' THEN eb.role(a.customer_id)='customer_owner'
  WHEN 'REVIEWER' THEN a.terms#>>'{reviewerArrangement,execution,primaryUserId}'=eb.user_id()::text AND eb.adjudicator_current(eb.user_id(),a.id)
  WHEN 'BACKUP' THEN a.terms#>>'{reviewerArrangement,execution,backupUserId}'=eb.user_id()::text AND eb.adjudicator_current(eb.user_id(),a.id)
  WHEN 'APPROVER' THEN a.terms#>>'{reviewerArrangement,execution,approverUserId}'=eb.user_id()::text AND eb.adjudicator_current(eb.user_id(),a.id)
  ELSE false END) $$;
CREATE FUNCTION eb.financial_access_v1(target uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT eb.agreement_access(target) OR eb.financial_seat(target,'REVIEWER') OR eb.financial_seat(target,'BACKUP') OR eb.financial_seat(target,'APPROVER') $$;
CREATE FUNCTION eb.financial_terms_v1(target uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object('id',id,'vendorId',vendor_id,'customerId',customer_id,'terms',terms,'termsDigest',terms_digest,'version',version,'acceptance',acceptance,'capUnits',reserve_cap::text,'coverageStart',coverage_start,'coverageEnd',coverage_end,'noticeDeadline',notice_deadline) FROM agreements WHERE id=target AND eb.financial_access_v1(target) $$;
CREATE FUNCTION eb.financial_deployment_v1(chain integer,escrow text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT to_jsonb(d) FROM escrow_deployments d WHERE chain_id=chain AND contract=escrow AND eb.user_id() IS NOT NULL $$;

CREATE TABLE financial_wallet_challenges(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),agreement_id uuid NOT NULL REFERENCES agreements(id),user_id uuid NOT NULL REFERENCES users(id),seat text NOT NULL CHECK(seat IN('VENDOR','CUSTOMER','REVIEWER','BACKUP','APPROVER')),chain_id integer NOT NULL CHECK(chain_id IN(31337,84532,8453)),address text NOT NULL CHECK(address ~ '^0x[0-9a-f]{40}$'),message text NOT NULL,terms_digest text NOT NULL,expires_at timestamptz NOT NULL,consumed_at timestamptz,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE financial_wallet_proofs(agreement_id uuid NOT NULL REFERENCES agreements(id),seat text NOT NULL,user_id uuid NOT NULL REFERENCES users(id),chain_id integer NOT NULL,address text NOT NULL,challenge_id uuid NOT NULL UNIQUE REFERENCES financial_wallet_challenges(id),signature text NOT NULL,terms_digest text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(agreement_id,seat),UNIQUE(agreement_id,address));
CREATE TABLE financial_registrations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),agreement_id uuid NOT NULL UNIQUE REFERENCES agreements(id),chain_id integer NOT NULL,contract text NOT NULL,onchain_terms jsonb NOT NULL,terms_hash text NOT NULL CHECK(terms_hash ~ '^0x[0-9a-f]{64}$'),created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(chain_id,contract) REFERENCES escrow_deployments);
CREATE TABLE financial_consents(registration_id uuid NOT NULL REFERENCES financial_registrations(id),seat text NOT NULL CHECK(seat IN('VENDOR','CUSTOMER')),user_id uuid NOT NULL REFERENCES users(id),wallet text NOT NULL,signature text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(registration_id,seat));
CREATE TABLE financial_registration_observations(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,registration_id uuid NOT NULL REFERENCES financial_registrations(id),transaction_hash text NOT NULL,block_number numeric(78,0) NOT NULL,block_hash text NOT NULL,state text NOT NULL CHECK(state IN('INCLUDED','FINALIZED')),observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(registration_id,transaction_hash,block_hash,state));
CREATE TABLE financial_transaction_intents(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),agreement_id uuid NOT NULL REFERENCES agreements(id),user_id uuid NOT NULL REFERENCES users(id),seat text NOT NULL,action text NOT NULL CHECK(action IN('REGISTER','APPROVE_EXACT','FUND','NOTICE','CHALLENGE','PROPOSE','CONFIRM','APPEAL','FINALIZE','WITHDRAW_PAYOUT','CREDIT_REFUND','WITHDRAW_REFUND')),claim_id uuid REFERENCES claims(id),preview jsonb NOT NULL,submission text NOT NULL DEFAULT 'PREPARED' CHECK(submission IN('PREPARED','REJECTED','SUBMITTED','BROADCAST_UNKNOWN','REPLACED','CANCELLED')),transaction_hash text,replacement_hash text,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE financial_transaction_observations(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,intent_id uuid NOT NULL REFERENCES financial_transaction_intents(id),transaction_hash text NOT NULL,state text NOT NULL,block_number text,block_hash text,observed_at timestamptz NOT NULL DEFAULT clock_timestamp());

CREATE FUNCTION eb.financial_proof_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Financial proof is immutable'; END IF;
 IF NEW.user_id<>eb.user_id() OR NOT eb.financial_seat(NEW.agreement_id,NEW.seat) OR NOT EXISTS(SELECT 1 FROM financial_wallet_challenges c JOIN agreements a ON a.id=c.agreement_id WHERE c.id=NEW.challenge_id AND c.consumed_at IS NOT NULL AND c.expires_at>now() AND c.agreement_id=NEW.agreement_id AND c.user_id=NEW.user_id AND c.seat=NEW.seat AND c.address=NEW.address AND c.chain_id=NEW.chain_id AND c.terms_digest=NEW.terms_digest AND a.terms_digest=NEW.terms_digest AND a.acceptance='ACCEPTED') THEN RAISE EXCEPTION 'Current exact financial wallet proof required'; END IF;
 IF EXISTS(SELECT 1 FROM financial_registrations WHERE agreement_id=NEW.agreement_id) THEN RAISE EXCEPTION 'Registration wallet arrangement is immutable'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER financial_proof_guard BEFORE INSERT OR UPDATE OR DELETE ON financial_wallet_proofs FOR EACH ROW EXECUTE FUNCTION eb.financial_proof_guard();
CREATE FUNCTION eb.financial_registration_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE a agreements; p record; seat_name text; field_name text; BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Financial registration is immutable'; END IF;
 SELECT * INTO a FROM agreements WHERE id=NEW.agreement_id;
 IF a.id IS NULL OR jsonb_typeof(NEW.onchain_terms) IS DISTINCT FROM 'object' OR (SELECT count(*) FROM jsonb_object_keys(NEW.onchain_terms))<>19 OR NOT(NEW.onchain_terms ?& ARRAY['agreementId','termsDigest','version','vendor','customer','beneficiary','reviewer','backupReviewer','decisionApprover','cap','startsAt','endsAt','noticeDeadline','curePeriod','challengePeriod','appealPeriod','reviewerTimeout','nonce','consentExpiry']) OR coalesce(NEW.onchain_terms->>'agreementId','') !~ '^0x[0-9a-f]{64}$' OR coalesce(NEW.onchain_terms->>'nonce','') !~ '^[0-9]{1,78}$' OR coalesce(NEW.onchain_terms->>'consentExpiry','') !~ '^[0-9]{1,20}$' OR EXISTS(SELECT 1 FROM jsonb_each(NEW.onchain_terms) item WHERE item.value='null'::jsonb) THEN RAISE EXCEPTION 'Complete exact registration struct required'; END IF;
 IF a.acceptance<>'ACCEPTED' OR NOT(eb.financial_seat(a.id,'VENDOR') OR eb.financial_seat(a.id,'CUSTOMER')) OR a.terms#>>'{commitment,format}'<>'exitbond-private-terms-v1' OR coalesce(a.terms#>>'{commitment,nonce}','') !~ '^[a-f0-9]{64}$' OR (a.terms->>'chainId')::integer<>NEW.chain_id THEN RAISE EXCEPTION 'Accepted private terms and correct network required'; END IF;
 IF (extract(epoch FROM a.coverage_start)*1000)::numeric%1000<>0 OR (extract(epoch FROM a.coverage_end)*1000)::numeric%1000<>0 OR (extract(epoch FROM a.notice_deadline)*1000)::numeric%1000<>0 THEN RAISE EXCEPTION 'Exact second precision required'; END IF;
 IF NEW.onchain_terms->>'termsDigest'<>'0x'||a.terms_digest OR (NEW.onchain_terms->>'version')::integer<>a.version OR (NEW.onchain_terms->>'cap')::numeric<>a.reserve_cap OR lower(NEW.onchain_terms->>'beneficiary')<>lower(a.terms->>'beneficiary') OR (NEW.onchain_terms->>'startsAt')::numeric<>extract(epoch FROM a.coverage_start) OR (NEW.onchain_terms->>'endsAt')::numeric<>extract(epoch FROM a.coverage_end) OR (NEW.onchain_terms->>'noticeDeadline')::numeric<>extract(epoch FROM a.notice_deadline) OR (NEW.onchain_terms->>'curePeriod')::numeric<>(a.terms->>'cureHours')::numeric*3600 OR (NEW.onchain_terms->>'challengePeriod')::numeric<>(a.terms->>'challengeHours')::numeric*3600 OR (NEW.onchain_terms->>'appealPeriod')::numeric<>(a.terms->>'appealHours')::numeric*3600 OR (NEW.onchain_terms->>'reviewerTimeout')::numeric<>(a.terms#>>'{reviewerArrangement,execution,reviewerTimeoutHours}')::numeric*3600 THEN RAISE EXCEPTION 'Registration terms mismatch'; END IF;
 FOR seat_name,field_name IN SELECT * FROM (VALUES('VENDOR','vendor'),('CUSTOMER','customer'),('REVIEWER','reviewer'),('BACKUP','backupReviewer'),('APPROVER','decisionApprover')) AS seats(seat,field) LOOP
  SELECT * INTO p FROM financial_wallet_proofs WHERE agreement_id=a.id AND seat=seat_name;
  IF p IS NULL OR p.chain_id<>NEW.chain_id OR p.terms_digest<>a.terms_digest OR lower(NEW.onchain_terms->>field_name)<>p.address THEN RAISE EXCEPTION 'Exact proven wallet arrangement required'; END IF;
  IF seat_name IN('REVIEWER','BACKUP','APPROVER') AND NOT eb.adjudicator_current(p.user_id,a.id) THEN RAISE EXCEPTION 'Reviewer authority expired'; END IF;
 END LOOP;
 RETURN NEW; END $$;
CREATE TRIGGER financial_registration_guard BEFORE INSERT OR UPDATE OR DELETE ON financial_registrations FOR EACH ROW EXECUTE FUNCTION eb.financial_registration_guard();
CREATE FUNCTION eb.confirm_financial_registration(target uuid,txhash text,blocknum numeric,blockhash text,observed_state text,observed_hash text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE r financial_registrations; BEGIN
 SELECT * INTO r FROM financial_registrations WHERE id=target FOR UPDATE;
 IF r.id IS NULL OR r.terms_hash<>observed_hash OR observed_state NOT IN('INCLUDED','FINALIZED') OR txhash !~ '^0x[0-9a-f]{64}$' OR blockhash !~ '^0x[0-9a-f]{64}$' OR blocknum<0 OR (SELECT count(*) FROM financial_consents WHERE registration_id=target)<>2 THEN RAISE EXCEPTION 'Canonical exact registration observation required'; END IF;
 INSERT INTO financial_registration_observations(registration_id,transaction_hash,block_number,block_hash,state) VALUES(target,txhash,blocknum,blockhash,observed_state) ON CONFLICT DO NOTHING;
 IF observed_state='FINALIZED' THEN INSERT INTO escrow_bindings(chain_id,contract,onchain_agreement,agreement_id,terms_digest) VALUES(r.chain_id,r.contract,r.onchain_terms->>'agreementId',r.agreement_id,substring(r.onchain_terms->>'termsDigest' FROM 3)) ON CONFLICT DO NOTHING; END IF;
 INSERT INTO financial_audit(chain_id,contract,action,details) VALUES(r.chain_id,r.contract,'REGISTRATION_OBSERVED',jsonb_build_object('registrationId',r.id,'transactionHash',txhash,'blockHash',blockhash,'state',observed_state,'environment',CASE WHEN r.chain_id=31337 THEN 'LOCAL_SIMULATION' ELSE 'EXTERNAL_NETWORK' END));
 END $$;

ALTER TABLE financial_wallet_challenges ENABLE ROW LEVEL SECURITY;ALTER TABLE financial_wallet_proofs ENABLE ROW LEVEL SECURITY;ALTER TABLE financial_registrations ENABLE ROW LEVEL SECURITY;ALTER TABLE financial_consents ENABLE ROW LEVEL SECURITY;ALTER TABLE financial_registration_observations ENABLE ROW LEVEL SECURITY;ALTER TABLE financial_transaction_intents ENABLE ROW LEVEL SECURITY;ALTER TABLE financial_transaction_observations ENABLE ROW LEVEL SECURITY;
CREATE POLICY financial_challenge_self ON financial_wallet_challenges TO exitbond_app USING(user_id=eb.user_id() AND eb.financial_seat(agreement_id,seat)) WITH CHECK(user_id=eb.user_id() AND eb.financial_seat(agreement_id,seat));
CREATE POLICY financial_proofs_read ON financial_wallet_proofs FOR SELECT TO exitbond_app USING(eb.financial_access_v1(agreement_id));
CREATE POLICY financial_proofs_insert ON financial_wallet_proofs FOR INSERT TO exitbond_app WITH CHECK(user_id=eb.user_id() AND eb.financial_seat(agreement_id,seat));
CREATE POLICY financial_registration_read ON financial_registrations FOR SELECT TO exitbond_app USING(eb.financial_access_v1(agreement_id));
CREATE POLICY financial_registration_insert ON financial_registrations FOR INSERT TO exitbond_app WITH CHECK(created_by=eb.user_id() AND (eb.financial_seat(agreement_id,'VENDOR') OR eb.financial_seat(agreement_id,'CUSTOMER')));
CREATE POLICY financial_consents_read ON financial_consents FOR SELECT TO exitbond_app USING(EXISTS(SELECT 1 FROM financial_registrations r WHERE r.id=registration_id AND eb.financial_access_v1(r.agreement_id)));
CREATE POLICY financial_consents_insert ON financial_consents FOR INSERT TO exitbond_app WITH CHECK(user_id=eb.user_id() AND EXISTS(SELECT 1 FROM financial_registrations r JOIN financial_wallet_proofs p ON p.agreement_id=r.agreement_id AND p.seat=financial_consents.seat WHERE r.id=registration_id AND p.user_id=eb.user_id() AND p.address=wallet AND eb.financial_seat(r.agreement_id,financial_consents.seat)));
CREATE POLICY financial_registration_observed_read ON financial_registration_observations FOR SELECT TO exitbond_app USING(EXISTS(SELECT 1 FROM financial_registrations r WHERE r.id=registration_id AND eb.financial_access_v1(r.agreement_id)));
CREATE POLICY financial_intents_self ON financial_transaction_intents TO exitbond_app USING(user_id=eb.user_id() AND eb.financial_seat(agreement_id,seat)) WITH CHECK(user_id=eb.user_id() AND eb.financial_seat(agreement_id,seat));
CREATE POLICY financial_intent_observed_self ON financial_transaction_observations TO exitbond_app USING(EXISTS(SELECT 1 FROM financial_transaction_intents i WHERE i.id=intent_id AND i.user_id=eb.user_id())) WITH CHECK(EXISTS(SELECT 1 FROM financial_transaction_intents i WHERE i.id=intent_id AND i.user_id=eb.user_id()));
GRANT SELECT,INSERT ON financial_wallet_challenges,financial_wallet_proofs,financial_registrations,financial_consents,financial_transaction_intents,financial_transaction_observations TO exitbond_app;
GRANT SELECT ON financial_registration_observations TO exitbond_app;
GRANT UPDATE(consumed_at) ON financial_wallet_challenges TO exitbond_app;
GRANT UPDATE(submission,transaction_hash,replacement_hash) ON financial_transaction_intents TO exitbond_app;
GRANT USAGE ON SEQUENCE financial_transaction_observations_id_seq TO exitbond_app;
REVOKE ALL ON FUNCTION eb.financial_seat(uuid,text),eb.financial_access_v1(uuid),eb.financial_terms_v1(uuid),eb.financial_deployment_v1(integer,text),eb.financial_proof_guard(),eb.financial_registration_guard(),eb.confirm_financial_registration(uuid,text,numeric,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.financial_seat(uuid,text),eb.financial_access_v1(uuid),eb.financial_terms_v1(uuid),eb.financial_deployment_v1(integer,text) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.confirm_financial_registration(uuid,text,numeric,text,text,text) TO exitbond_finance;

-- Network-correct projection functions; existing journal history is never rewritten.
ALTER TABLE agreements DROP CONSTRAINT agreements_financial_status_check;
ALTER TABLE agreements ADD CONSTRAINT agreements_financial_status_check CHECK(financial_status IN('UNFUNDED','PENDING','FINALIZED','LOCAL_FINALIZED'));
CREATE OR REPLACE FUNCTION eb.apply_chain_event(pkey text,chain integer,escrow text,blocknum numeric,blockhash text,txhash text,logindex integer,onchainid text,eventname text,eventvalues jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE aid uuid; org uuid; cap numeric; before jsonb; after jsonb; amount numeric; released numeric; source_account text; target_account text; postings jsonb; generation integer; journal_key text;
BEGIN
 IF EXISTS(SELECT 1 FROM chain_events WHERE event_key=pkey AND canonical) THEN RETURN; END IF;
 SELECT activation+1 INTO generation FROM chain_events WHERE event_key=pkey;generation:=coalesce(generation,1);journal_key:=pkey||':activation:'||generation::text;
 IF NOT EXISTS(SELECT 1 FROM chain_blocks WHERE chain_id=chain AND contract=escrow AND hash=blockhash AND number=blocknum AND canonical) THEN RAISE EXCEPTION 'Unverified canonical block'; END IF;
 SELECT b.agreement_id,a.customer_id,a.reserve_cap INTO aid,org,cap FROM escrow_bindings b JOIN agreements a ON a.id=b.agreement_id WHERE b.chain_id=chain AND b.contract=escrow AND b.onchain_agreement=onchainid AND b.terms_digest=a.terms_digest;
 IF aid IS NULL THEN RAISE EXCEPTION 'Unknown exact-version agreement binding'; END IF;
 INSERT INTO financial_projections VALUES(aid,'{"funded":"0","availableLocked":"0","claimEncumbered":"0","payoutCredits":"0","refundCredits":"0","paid":"0","refunded":"0"}',now()) ON CONFLICT DO NOTHING;
 SELECT buckets INTO before FROM financial_projections WHERE agreement_id=aid FOR UPDATE; after:=before;
 amount:=coalesce((eventvalues->>'amount')::numeric,0);
 IF eventname='Funded' THEN
  IF amount<>cap OR (before->>'funded')::numeric<>0 THEN RAISE EXCEPTION 'Invalid funding'; END IF;
  after:=jsonb_set(jsonb_set(after,'{funded}',to_jsonb(amount::text)),'{availableLocked}',to_jsonb(amount::text));source_account:='reserve:external';target_account:='reserve:available';
 ELSIF eventname='Notice' THEN
  amount:=(eventvalues->>'encumbered')::numeric;IF amount<=0 OR amount<>(before->>'availableLocked')::numeric OR (before->>'claimEncumbered')::numeric<>0 THEN RAISE EXCEPTION 'Invalid encumbrance'; END IF;
  after:=jsonb_set(jsonb_set(after,'{availableLocked}','"0"'),'{claimEncumbered}',to_jsonb(amount::text));source_account:='reserve:available';target_account:='reserve:encumbered';
 ELSIF eventname='Credited' THEN
  amount:=(eventvalues->>'payout')::numeric;released:=(eventvalues->>'released')::numeric;
  IF amount<0 OR released<0 OR amount+released<>(before->>'claimEncumbered')::numeric THEN RAISE EXCEPTION 'Invalid decision'; END IF;
  after:=jsonb_set(jsonb_set(jsonb_set(after,'{claimEncumbered}','"0"'),'{availableLocked}',to_jsonb(((before->>'availableLocked')::numeric+released)::text)),'{payoutCredits}',to_jsonb(((before->>'payoutCredits')::numeric+amount)::text));
  postings:='[]';IF amount>0 THEN postings:=postings||jsonb_build_array(jsonb_build_object('account','reserve:payout_credit','units',amount::text),jsonb_build_object('account','reserve:encumbered','units',(-amount)::text));END IF;
  IF released>0 THEN postings:=postings||jsonb_build_array(jsonb_build_object('account','reserve:available','units',released::text),jsonb_build_object('account','reserve:encumbered','units',(-released)::text));END IF;
 ELSIF eventname='PayoutWithdrawn' THEN
  IF amount<=0 OR amount<>(before->>'payoutCredits')::numeric THEN RAISE EXCEPTION 'Invalid payout'; END IF;
  after:=jsonb_set(jsonb_set(after,'{payoutCredits}','"0"'),'{paid}',to_jsonb(((before->>'paid')::numeric+amount)::text));source_account:='reserve:payout_credit';target_account:='reserve:paid';
 ELSIF eventname='RefundCredited' THEN
  IF amount<=0 OR amount<>(before->>'availableLocked')::numeric OR (before->>'claimEncumbered')::numeric<>0 THEN RAISE EXCEPTION 'Invalid refund'; END IF;
  after:=jsonb_set(jsonb_set(after,'{availableLocked}','"0"'),'{refundCredits}',to_jsonb(((before->>'refundCredits')::numeric+amount)::text));source_account:='reserve:available';target_account:='reserve:refund_credit';
 ELSIF eventname='RefundWithdrawn' THEN
  IF amount<=0 OR amount<>(before->>'refundCredits')::numeric THEN RAISE EXCEPTION 'Invalid refund withdrawal'; END IF;
  after:=jsonb_set(jsonb_set(after,'{refundCredits}','"0"'),'{refunded}',to_jsonb(((before->>'refunded')::numeric+amount)::text));source_account:='reserve:refund_credit';target_account:='reserve:refunded';
 ELSE RAISE EXCEPTION 'Unsupported financial event'; END IF;
 IF postings IS NULL THEN postings:=jsonb_build_array(jsonb_build_object('account',target_account,'units',amount::text),jsonb_build_object('account',source_account,'units',(-amount)::text));END IF;
 INSERT INTO chain_events VALUES(pkey,chain,escrow,blocknum,blockhash,txhash,logindex,aid,eventname,eventvalues,before,after,true,generation,now()) ON CONFLICT(event_key) DO UPDATE SET canonical=true,activation=excluded.activation,before_buckets=excluded.before_buckets,after_buckets=excluded.after_buckets;
 INSERT INTO journal_entries(id,source_key,organization_id,agreement_id,domain,asset,postings,reason) VALUES(journal_key,journal_key,org,aid,'CUSTOMER_RESERVE',jsonb_build_object('symbol',CASE WHEN chain=31337 THEN 'TESTUSDC' ELSE 'USDC' END,'decimals',6,'chainId',chain,'environment',CASE WHEN chain=31337 THEN 'LOCAL_SIMULATION' WHEN chain=84532 THEN 'BASE_SEPOLIA_EXTERNAL' ELSE 'BASE_MAINNET' END,'tokenAddress',(SELECT token FROM escrow_deployments WHERE chain_id=chain AND contract=escrow)),postings,eventname);
 UPDATE financial_projections SET buckets=after,updated_at=now() WHERE agreement_id=aid;
 INSERT INTO financial_audit(chain_id,contract,action,event_key,details) VALUES(chain,escrow,'EVENT_APPLIED',pkey,jsonb_build_object('name',eventname));
END $$;

-- Public proof accepted-scope metadata contains counts, not private object identifiers or URLs.
CREATE OR REPLACE FUNCTION eb.public_proof(slug_value text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object(
 'slug',p.slug,'label',p.label,'scopeSummary',p.scope_summary,'exclusions',p.exclusions,'allowedOrigins',p.allowed_origins,'consentedAt',p.consented_at,
 'acceptedScope',jsonb_build_object('termsVersion',a.version,'profile',a.terms#>>'{scope,profile}','sourceVersion',a.terms#>>'{scope,sourceVersion}','bookCount',jsonb_array_length(a.terms#>'{scope,bookIds}'),'pageCount',jsonb_array_length(a.terms#>'{scope,pageIds}'),'requiredObjectCount',jsonb_array_length(a.terms#>'{scope,requiredObjectIds}'),'exclusionCount',jsonb_array_length(a.terms#>'{scope,exclusions}'),'capability','Read-only BookStack explicit-principal probe profile; no source editing engine or unsupported revisions'),'asset',CASE WHEN (a.terms->>'chainId')::integer=31337 THEN 'TESTUSDC' ELSE 'USDC' END,'networkEnvironment',CASE WHEN (a.terms->>'chainId')::integer=31337 THEN 'LOCAL_SIMULATION' WHEN (a.terms->>'chainId')::integer=84532 THEN 'BASE_SEPOLIA_EXTERNAL' ELSE 'BASE_MAINNET' END,'acceptance',a.acceptance,'financialStatus',a.financial_status,'reserveCap',a.reserve_cap::text,'finalizedAllocation',a.finalized_allocation::text,
 'coverageStart',a.coverage_start,'coverageEnd',a.coverage_end,'noticeDeadline',a.notice_deadline,'recoveryHealth',a.recovery_status,
 'chain',CASE WHEN b.agreement_id IS NULL THEN NULL ELSE jsonb_build_object('chainId',b.chain_id,'contract',b.contract,'agreementReference',b.onchain_agreement,'token',d.token,'observedAt',c.observed_at,'indexedBlock',c.block_number::text,'indexedBlockHash',c.block_hash) END,
 'snapshot',CASE WHEN s.id IS NULL THEN NULL ELSE jsonb_build_object('state',s.state,'createdAt',s.created_at,'reportResult',coalesce(s.report->'report'->>'result',s.report->>'result'),'completedAt',coalesce(s.report->'report'->>'completedAt',s.report->>'completedAt'),'expiresAt',coalesce(s.report->'report'->>'expiresAt',s.report->>'expiresAt'),'signed',s.report ? 'signatureBase64') END,
 'openClaims',(SELECT count(*) FROM claims cl WHERE cl.agreement_id=a.id AND cl.state NOT IN ('DRAFT','WITHDRAWN') AND coalesce(cl.case_data->>'settlement','')<>'PAID')::text
 ) FROM public_proofs p JOIN agreements a ON a.id=p.agreement_id AND a.terms_digest=p.terms_digest
 LEFT JOIN escrow_bindings b ON b.agreement_id=a.id LEFT JOIN escrow_deployments d ON (d.chain_id,d.contract)=(b.chain_id,b.contract)
 LEFT JOIN chain_cursors c ON (c.chain_id,c.contract)=(b.chain_id,b.contract)
 LEFT JOIN LATERAL(SELECT state,created_at,report,id FROM snapshots WHERE agreement_id=a.id AND state<>'DELETED' ORDER BY created_at DESC LIMIT 1)s ON true
 WHERE p.slug=slug_value AND p.state='PUBLISHED' AND p.exclusions @> ARRAY(SELECT jsonb_array_elements_text(a.terms#>'{scope,exclusions}'))
$$;
CREATE OR REPLACE FUNCTION eb.finance_summary(target uuid) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE result jsonb;
BEGIN
 IF NOT eb.finance_access(target) THEN RETURN NULL; END IF;
 SELECT jsonb_build_object('asset',CASE WHEN (a.terms->>'chainId')::integer=31337 THEN 'TESTUSDC' ELSE 'USDC' END,'environment',CASE WHEN (a.terms->>'chainId')::integer=31337 THEN 'LOCAL_SIMULATION' WHEN (a.terms->>'chainId')::integer=84532 THEN 'BASE_SEPOLIA_EXTERNAL' ELSE 'BASE_MAINNET' END,'agreementId',a.id,'vendorId',a.vendor_id,'customerId',a.customer_id,'financialStatus',a.financial_status,'finalizedAllocation',a.finalized_allocation::text,'reserveCap',a.reserve_cap::text,'termsDigest',a.terms_digest,'chainId',b.chain_id,'contract',b.contract,'onchainAgreement',b.onchain_agreement,'codeHash',d.code_hash,'deploymentReview',d.review_reference,'buckets',p.buckets,'projectionAt',p.updated_at,'cursorBlock',c.block_number::text,'cursorHash',c.block_hash,'cursorObservedAt',c.observed_at) INTO result FROM agreements a LEFT JOIN escrow_bindings b ON b.agreement_id=a.id LEFT JOIN escrow_deployments d ON d.chain_id=b.chain_id AND d.contract=b.contract LEFT JOIN financial_projections p ON p.agreement_id=a.id LEFT JOIN chain_cursors c ON c.chain_id=b.chain_id AND c.contract=b.contract WHERE a.id=target;
 RETURN result;
END $$;
CREATE OR REPLACE FUNCTION eb.refresh_chain_finality(chain integer,escrow text,safe numeric,finalized numeric) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE b record; final_buckets jsonb; BEGIN
 IF finalized>safe THEN RAISE EXCEPTION 'Invalid finality heads'; END IF;
 UPDATE chain_blocks SET finality=CASE WHEN number<=finalized THEN 'FINALIZED' WHEN number<=safe THEN 'POLICY_CONFIRMED' ELSE 'INCLUDED' END WHERE chain_id=chain AND contract=escrow AND canonical;
 FOR b IN SELECT * FROM escrow_bindings WHERE chain_id=chain AND contract=escrow LOOP
  SELECT after_buckets INTO final_buckets FROM chain_events WHERE agreement_id=b.agreement_id AND canonical AND block_number<=finalized ORDER BY block_number DESC,log_index DESC LIMIT 1;
  UPDATE agreements SET financial_status=CASE WHEN final_buckets IS NOT NULL AND (final_buckets->>'funded')::numeric>0 THEN CASE WHEN chain=31337 THEN 'LOCAL_FINALIZED' ELSE 'FINALIZED' END WHEN EXISTS(SELECT 1 FROM chain_events WHERE agreement_id=b.agreement_id AND canonical) THEN 'PENDING' ELSE 'UNFUNDED' END,finalized_allocation=coalesce((final_buckets->>'funded')::numeric-(final_buckets->>'paid')::numeric-(final_buckets->>'refunded')::numeric,0),revision=revision+1 WHERE id=b.agreement_id;
 END LOOP;
END $$;
