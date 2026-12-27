-- FREEZE/READY: financial owner reviewed; apply only to explicitly selected validation55440. No human approvals are seeded.
ALTER TABLE claims ADD COLUMN commitment_format text NOT NULL DEFAULT 'LEGACY_V1' CHECK(commitment_format IN('LEGACY_V1','EXITBOND_CLAIM_COMMITMENT_V2'));
ALTER TABLE claims ALTER COLUMN commitment_format SET DEFAULT 'EXITBOND_CLAIM_COMMITMENT_V2';
CREATE FUNCTION eb.financial_assignments_v1(after_id uuid,page_limit integer) RETURNS TABLE(agreement_id uuid,terms_version integer,seats text[]) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT a.id,a.version,ARRAY(SELECT s FROM unnest(ARRAY['REVIEWER','BACKUP','APPROVER']) s WHERE eb.financial_seat(a.id,s))
 FROM agreements a WHERE a.acceptance='ACCEPTED' AND (after_id IS NULL OR a.id>after_id)
 AND (eb.financial_seat(a.id,'REVIEWER') OR eb.financial_seat(a.id,'BACKUP') OR eb.financial_seat(a.id,'APPROVER'))
 ORDER BY a.id LIMIT greatest(1,least(page_limit,101))
$$;
CREATE FUNCTION eb.claim_chain_freshness(target uuid) RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT c.observed_at FROM claims cl JOIN escrow_bindings b ON b.agreement_id=cl.agreement_id JOIN chain_cursors c ON(c.chain_id,c.contract)=(b.chain_id,b.contract) WHERE cl.id=target AND eb.claim_access(target)
$$;
CREATE FUNCTION eb.financial_intent_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 PERFORM 1 FROM financial_registrations WHERE agreement_id=NEW.agreement_id FOR UPDATE;
 IF EXISTS(SELECT 1 FROM financial_transaction_intents i WHERE i.agreement_id=NEW.agreement_id AND i.action=NEW.action AND i.claim_id IS NOT DISTINCT FROM NEW.claim_id
   AND NOT(i.submission='REJECTED' AND i.transaction_hash IS NULL AND i.replacement_hash IS NULL)
   AND coalesce((SELECT o.state FROM financial_transaction_observations o WHERE o.intent_id=i.id ORDER BY o.id DESC LIMIT 1),'UNOBSERVED') NOT IN('FINALIZED','REVERTED'))
 THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='RECONCILE_BEFORE_RETRY';END IF;
 RETURN NEW;END $$;
CREATE TRIGGER financial_intent_guard BEFORE INSERT ON financial_transaction_intents FOR EACH ROW EXECUTE FUNCTION eb.financial_intent_guard();
CREATE FUNCTION eb.financial_action_audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 INSERT INTO security_events(actor_id,action,details) VALUES(eb.user_id(),'financial.'||TG_TABLE_NAME||'.'||lower(TG_OP),jsonb_build_object('recordId',coalesce(to_jsonb(NEW)->>'id',to_jsonb(NEW)->>'registration_id',to_jsonb(NEW)->>'agreement_id'),'agreementId',to_jsonb(NEW)->>'agreement_id','seat',to_jsonb(NEW)->>'seat','state',coalesce(to_jsonb(NEW)->>'submission',to_jsonb(NEW)->>'state')));
 RETURN NEW;END $$;
CREATE TRIGGER financial_proof_audit AFTER INSERT ON financial_wallet_proofs FOR EACH ROW EXECUTE FUNCTION eb.financial_action_audit();
CREATE TRIGGER financial_registration_audit AFTER INSERT ON financial_registrations FOR EACH ROW EXECUTE FUNCTION eb.financial_action_audit();
CREATE TRIGGER financial_consent_audit AFTER INSERT ON financial_consents FOR EACH ROW EXECUTE FUNCTION eb.financial_action_audit();
CREATE TRIGGER financial_intent_audit AFTER INSERT OR UPDATE ON financial_transaction_intents FOR EACH ROW EXECUTE FUNCTION eb.financial_action_audit();
REVOKE INSERT ON financial_transaction_observations FROM exitbond_app;
CREATE FUNCTION eb.record_financial_transaction_observation(target uuid,txhash text,observed_state text,blocknum text,blockhash text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF target IS NULL OR txhash IS NULL OR txhash !~ '^0x[0-9a-f]{64}$' OR observed_state IS NULL OR observed_state NOT IN('NOT_OBSERVED','MISMATCH','REVERTED','INCLUDED','FINALIZED','ORPHANED')
 OR NOT EXISTS(SELECT 1 FROM financial_transaction_intents WHERE id=target AND txhash=coalesce(replacement_hash,transaction_hash))
 OR (observed_state IN('INCLUDED','FINALIZED','REVERTED') AND (coalesce(blocknum,'') !~ '^[0-9]{1,78}$' OR coalesce(blockhash,'') !~ '^0x[0-9a-f]{64}$')) THEN RAISE EXCEPTION 'Exact transaction observation required';END IF;
 INSERT INTO financial_transaction_observations(intent_id,transaction_hash,state,block_number,block_hash) VALUES(target,txhash,observed_state,blocknum,blockhash);
 END $$;
CREATE OR REPLACE FUNCTION eb.confirm_financial_registration(target uuid,txhash text,blocknum numeric,blockhash text,observed_state text,observed_hash text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE r financial_registrations; BEGIN
 SELECT * INTO r FROM financial_registrations WHERE id=target FOR UPDATE;
 IF r.id IS NULL OR observed_hash IS DISTINCT FROM r.terms_hash OR coalesce(observed_state,'') NOT IN('INCLUDED','FINALIZED') OR coalesce(txhash,'') !~ '^0x[0-9a-f]{64}$' OR coalesce(blockhash,'') !~ '^0x[0-9a-f]{64}$' OR blocknum IS NULL OR blocknum<0 OR trunc(blocknum)<>blocknum OR (SELECT count(*) FROM financial_consents WHERE registration_id=target)<>2 THEN RAISE EXCEPTION 'Canonical exact registration observation required'; END IF;
 IF EXISTS(SELECT 1 FROM escrow_bindings b WHERE (b.agreement_id=r.agreement_id OR (b.chain_id=r.chain_id AND b.contract=r.contract AND b.onchain_agreement=r.onchain_terms->>'agreementId')) AND (b.agreement_id<>r.agreement_id OR b.chain_id<>r.chain_id OR b.contract<>r.contract OR b.onchain_agreement<>r.onchain_terms->>'agreementId' OR b.terms_digest<>substring(r.onchain_terms->>'termsDigest' FROM 3))) THEN RAISE EXCEPTION 'Conflicting immutable registration binding';END IF;
 INSERT INTO financial_registration_observations(registration_id,transaction_hash,block_number,block_hash,state) VALUES(target,txhash,blocknum,blockhash,observed_state) ON CONFLICT DO NOTHING;
 IF observed_state='FINALIZED' THEN INSERT INTO escrow_bindings(chain_id,contract,onchain_agreement,agreement_id,terms_digest) VALUES(r.chain_id,r.contract,r.onchain_terms->>'agreementId',r.agreement_id,substring(r.onchain_terms->>'termsDigest' FROM 3)) ON CONFLICT DO NOTHING; END IF;
 INSERT INTO financial_audit(chain_id,contract,action,details) VALUES(r.chain_id,r.contract,'REGISTRATION_OBSERVED',jsonb_build_object('registrationId',r.id,'transactionHash',txhash,'blockHash',blockhash,'state',observed_state,'environment',CASE WHEN r.chain_id=31337 THEN 'LOCAL_SIMULATION' ELSE 'EXTERNAL_NETWORK' END));END $$;
REVOKE ALL ON FUNCTION eb.financial_assignments_v1(uuid,integer),eb.claim_chain_freshness(uuid),eb.financial_intent_guard(),eb.financial_action_audit(),eb.record_financial_transaction_observation(uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.financial_assignments_v1(uuid,integer),eb.claim_chain_freshness(uuid) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.record_financial_transaction_observation(uuid,text,text,text,text) TO exitbond_finance;
GRANT SELECT ON financial_transaction_intents,financial_transaction_observations,financial_registrations TO exitbond_finance;
CREATE POLICY financial_worker_intents ON financial_transaction_intents FOR SELECT TO exitbond_finance USING(true);
CREATE POLICY financial_worker_observations ON financial_transaction_observations FOR SELECT TO exitbond_finance USING(true);
CREATE POLICY financial_worker_registrations ON financial_registrations FOR SELECT TO exitbond_finance USING(true);
