-- Dedicated system identities do not bypass RLS and cannot edit reviewed deployment/party bindings.
DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='exitbond_finance') THEN CREATE ROLE exitbond_finance NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF; END $$;
DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='exitbond_billing') THEN CREATE ROLE exitbond_billing NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF; END $$;
GRANT USAGE ON SCHEMA public,eb TO exitbond_finance,exitbond_billing;
CREATE TABLE escrow_deployments(chain_id integer NOT NULL CHECK(chain_id=84532),contract text NOT NULL CHECK(contract ~ '^0x[0-9a-f]{40}$'),token text NOT NULL CHECK(token='0x036cbd53842c5426634e7929541ec2318f3dcf7e'),code_hash text NOT NULL CHECK(code_hash ~ '^0x[0-9a-f]{64}$'),deployment_block numeric(78,0) NOT NULL CHECK(deployment_block>=0),review_reference text NOT NULL CHECK(length(review_reference)>0),PRIMARY KEY(chain_id,contract));
CREATE TABLE escrow_bindings(chain_id integer NOT NULL,contract text NOT NULL,onchain_agreement text NOT NULL CHECK(onchain_agreement ~ '^0x[0-9a-f]{64}$'),agreement_id uuid NOT NULL UNIQUE REFERENCES agreements(id),terms_digest text NOT NULL CHECK(terms_digest ~ '^[a-f0-9]{64}$'),PRIMARY KEY(chain_id,contract,onchain_agreement),FOREIGN KEY(chain_id,contract) REFERENCES escrow_deployments);
CREATE FUNCTION eb.binding_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$ BEGIN IF NOT EXISTS(SELECT 1 FROM agreements WHERE id=NEW.agreement_id AND acceptance='ACCEPTED' AND terms_digest=NEW.terms_digest) THEN RAISE EXCEPTION 'Exact accepted agreement required'; END IF; RETURN NEW; END $$;
CREATE TRIGGER binding_guard BEFORE INSERT OR UPDATE ON escrow_bindings FOR EACH ROW EXECUTE FUNCTION eb.binding_guard();
CREATE TABLE chain_cursors(chain_id integer NOT NULL,contract text NOT NULL,block_number numeric(78,0) NOT NULL,block_hash text NOT NULL,PRIMARY KEY(chain_id,contract),FOREIGN KEY(chain_id,contract) REFERENCES escrow_deployments);
CREATE TABLE chain_blocks(chain_id integer NOT NULL,contract text NOT NULL,number numeric(78,0) NOT NULL,hash text NOT NULL,parent_hash text NOT NULL,timestamp numeric(78,0) NOT NULL,canonical boolean NOT NULL,finality text NOT NULL CHECK(finality IN ('INCLUDED','POLICY_CONFIRMED','FINALIZED')),PRIMARY KEY(chain_id,contract,hash),FOREIGN KEY(chain_id,contract) REFERENCES escrow_deployments);
CREATE UNIQUE INDEX canonical_block_number ON chain_blocks(chain_id,contract,number) WHERE canonical;
CREATE FUNCTION eb.valid_reserve(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT jsonb_typeof(value)='object' AND (SELECT count(*)=7 FROM jsonb_object_keys(value)) AND NOT EXISTS(SELECT 1 FROM jsonb_each_text(value) WHERE key NOT IN ('funded','availableLocked','claimEncumbered','payoutCredits','refundCredits','paid','refunded') OR value !~ '^(0|[1-9][0-9]{0,77})$') AND (value->>'funded')::numeric=(value->>'availableLocked')::numeric+(value->>'claimEncumbered')::numeric+(value->>'payoutCredits')::numeric+(value->>'refundCredits')::numeric+(value->>'paid')::numeric+(value->>'refunded')::numeric $$;
CREATE TABLE financial_projections(agreement_id uuid PRIMARY KEY REFERENCES agreements(id),buckets jsonb NOT NULL CHECK(eb.valid_reserve(buckets)),updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE chain_events(event_key text PRIMARY KEY,chain_id integer NOT NULL,contract text NOT NULL,block_number numeric(78,0) NOT NULL,block_hash text NOT NULL,transaction_hash text NOT NULL,log_index integer NOT NULL CHECK(log_index>=0),agreement_id uuid NOT NULL REFERENCES agreements(id),name text NOT NULL,event_values jsonb NOT NULL,before_buckets jsonb NOT NULL CHECK(eb.valid_reserve(before_buckets)),after_buckets jsonb NOT NULL CHECK(eb.valid_reserve(after_buckets)),canonical boolean NOT NULL DEFAULT true,activation integer NOT NULL DEFAULT 1,recorded_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(chain_id,contract,block_hash) REFERENCES chain_blocks(chain_id,contract,hash));
CREATE INDEX chain_events_agreement ON chain_events(agreement_id,block_number,log_index) WHERE canonical;
CREATE TABLE journal_entries(id text PRIMARY KEY,source_key text NOT NULL UNIQUE,organization_id uuid NOT NULL REFERENCES organizations(id),agreement_id uuid REFERENCES agreements(id),domain text NOT NULL CHECK(domain IN ('CUSTOMER_RESERVE','PLATFORM_REVENUE')),asset jsonb NOT NULL,postings jsonb NOT NULL,reason text NOT NULL,reverses text REFERENCES journal_entries(id),recorded_at timestamptz NOT NULL DEFAULT now());
CREATE FUNCTION eb.journal_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$ DECLARE total numeric; invalid boolean; BEGIN IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Append-only journal'; END IF; IF jsonb_typeof(NEW.postings)<>'array' OR jsonb_array_length(NEW.postings)<2 OR jsonb_array_length(NEW.postings)>100 THEN RAISE EXCEPTION 'Invalid postings'; END IF; SELECT sum((v->>'units')::numeric),bool_or((v->>'units') !~ '^-?[1-9][0-9]{0,77}$' OR (v->>'account') NOT LIKE CASE WHEN NEW.domain='CUSTOMER_RESERVE' THEN 'reserve:%' ELSE 'platform:%' END) INTO total,invalid FROM jsonb_array_elements(NEW.postings) v; IF total<>0 OR invalid OR total IS NULL THEN RAISE EXCEPTION 'Unbalanced or mixed domain journal'; END IF; RETURN NEW; END $$;
CREATE TRIGGER journal_guard BEFORE INSERT OR UPDATE OR DELETE ON journal_entries FOR EACH ROW EXECUTE FUNCTION eb.journal_guard();
CREATE TABLE financial_audit(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,chain_id integer NOT NULL,contract text NOT NULL,action text NOT NULL,event_key text,details jsonb NOT NULL,recorded_at timestamptz NOT NULL DEFAULT clock_timestamp());

CREATE FUNCTION eb.apply_chain_event(pkey text,chain integer,escrow text,blocknum numeric,blockhash text,txhash text,logindex integer,onchainid text,eventname text,eventvalues jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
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
 INSERT INTO journal_entries(id,source_key,organization_id,agreement_id,domain,asset,postings,reason) VALUES(journal_key,journal_key,org,aid,'CUSTOMER_RESERVE',jsonb_build_object('symbol','USDC','decimals',6,'chainId',chain,'tokenAddress','0x036CbD53842c5426634e7929541eC2318f3dCF7e'),postings,eventname);
 UPDATE financial_projections SET buckets=after,updated_at=now() WHERE agreement_id=aid;
 INSERT INTO financial_audit(chain_id,contract,action,event_key,details) VALUES(chain,escrow,'EVENT_APPLIED',pkey,jsonb_build_object('name',eventname));
END $$;

CREATE FUNCTION eb.orphan_chain_after(chain integer,escrow text,ancestor numeric) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE e record; j record; inverted jsonb; rid text; BEGIN
 FOR e IN SELECT * FROM chain_events WHERE chain_id=chain AND contract=escrow AND canonical AND block_number>ancestor ORDER BY block_number DESC,log_index DESC LOOP
  SELECT * INTO j FROM journal_entries WHERE source_key=e.event_key||':activation:'||e.activation::text;
  SELECT jsonb_agg(jsonb_build_object('account',v->>'account','units',(-(v->>'units')::numeric)::text)) INTO inverted FROM jsonb_array_elements(j.postings) v;
  rid:='reorg:'||j.id;
  INSERT INTO journal_entries(id,source_key,organization_id,agreement_id,domain,asset,postings,reason,reverses) VALUES(rid,rid,j.organization_id,j.agreement_id,j.domain,j.asset,inverted,'CHAIN_REORGANIZATION',j.id) ON CONFLICT DO NOTHING;
  UPDATE financial_projections SET buckets=e.before_buckets,updated_at=now() WHERE agreement_id=e.agreement_id;
  UPDATE chain_events SET canonical=false WHERE event_key=e.event_key;
  INSERT INTO financial_audit(chain_id,contract,action,event_key,details) VALUES(chain,escrow,'EVENT_ORPHANED',e.event_key,jsonb_build_object('ancestor',ancestor::text));
 END LOOP;
 UPDATE chain_blocks SET canonical=false WHERE chain_id=chain AND contract=escrow AND number>ancestor AND canonical;
END $$;
CREATE FUNCTION eb.refresh_chain_finality(chain integer,escrow text,safe numeric,finalized numeric) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE b record; final_buckets jsonb; BEGIN
 IF finalized>safe THEN RAISE EXCEPTION 'Invalid finality heads'; END IF;
 UPDATE chain_blocks SET finality=CASE WHEN number<=finalized THEN 'FINALIZED' WHEN number<=safe THEN 'POLICY_CONFIRMED' ELSE 'INCLUDED' END WHERE chain_id=chain AND contract=escrow AND canonical;
 FOR b IN SELECT * FROM escrow_bindings WHERE chain_id=chain AND contract=escrow LOOP
  SELECT after_buckets INTO final_buckets FROM chain_events WHERE agreement_id=b.agreement_id AND canonical AND block_number<=finalized ORDER BY block_number DESC,log_index DESC LIMIT 1;
  UPDATE agreements SET financial_status=CASE WHEN final_buckets IS NOT NULL AND (final_buckets->>'funded')::numeric>0 THEN 'FINALIZED' WHEN EXISTS(SELECT 1 FROM chain_events WHERE agreement_id=b.agreement_id AND canonical) THEN 'PENDING' ELSE 'UNFUNDED' END,finalized_allocation=coalesce((final_buckets->>'funded')::numeric-(final_buckets->>'paid')::numeric-(final_buckets->>'refunded')::numeric,0),revision=revision+1 WHERE id=b.agreement_id;
 END LOOP;
END $$;

CREATE TABLE billing_accounts(organization_id uuid PRIMARY KEY REFERENCES organizations(id),stripe_customer_id text NOT NULL UNIQUE,stripe_subscription_id text UNIQUE,projection jsonb,updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE billing_events(id text PRIMARY KEY,type text NOT NULL,created bigint NOT NULL,customer_id text,body bytea NOT NULL,digest text NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'),state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','PROCESSED','DEAD_LETTER')),attempts integer NOT NULL DEFAULT 0,available_at timestamptz NOT NULL DEFAULT now(),processed_at timestamptz,error_code text,received_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX billing_events_pending ON billing_events(available_at) WHERE state='PENDING';

ALTER TABLE escrow_deployments ENABLE ROW LEVEL SECURITY;ALTER TABLE escrow_bindings ENABLE ROW LEVEL SECURITY;ALTER TABLE chain_cursors ENABLE ROW LEVEL SECURITY;ALTER TABLE chain_blocks ENABLE ROW LEVEL SECURITY;ALTER TABLE chain_events ENABLE ROW LEVEL SECURITY;ALTER TABLE financial_projections ENABLE ROW LEVEL SECURITY;ALTER TABLE journal_entries ENABLE ROW LEVEL SECURITY;ALTER TABLE financial_audit ENABLE ROW LEVEL SECURITY;ALTER TABLE billing_accounts ENABLE ROW LEVEL SECURITY;ALTER TABLE billing_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY deployment_service ON escrow_deployments TO exitbond_finance USING(true);
CREATE POLICY binding_service ON escrow_bindings TO exitbond_finance USING(true);
CREATE POLICY cursor_service ON chain_cursors TO exitbond_finance USING(true) WITH CHECK(true);
CREATE POLICY block_service ON chain_blocks TO exitbond_finance USING(true) WITH CHECK(true);
CREATE POLICY event_service ON chain_events TO exitbond_finance USING(true);
CREATE POLICY projection_service ON financial_projections TO exitbond_finance USING(true);
CREATE POLICY projection_parties ON financial_projections FOR SELECT TO exitbond_app USING(eb.agreement_access(agreement_id));
CREATE POLICY journal_parties ON journal_entries FOR SELECT TO exitbond_app USING(eb.member(organization_id) OR (agreement_id IS NOT NULL AND eb.agreement_access(agreement_id)));
CREATE POLICY journal_service ON journal_entries FOR SELECT TO exitbond_finance USING(true);
CREATE POLICY financial_audit_service ON financial_audit FOR SELECT TO exitbond_finance USING(true);
CREATE POLICY billing_service ON billing_accounts TO exitbond_billing USING(true) WITH CHECK(true);
CREATE POLICY billing_account_member ON billing_accounts FOR SELECT TO exitbond_app USING(eb.member(organization_id));
CREATE POLICY billing_event_service ON billing_events TO exitbond_billing USING(true) WITH CHECK(true);
GRANT SELECT ON escrow_deployments,escrow_bindings,chain_cursors,chain_blocks,chain_events,financial_projections,journal_entries,financial_audit TO exitbond_finance;
GRANT INSERT,UPDATE ON chain_cursors,chain_blocks TO exitbond_finance;
GRANT SELECT ON financial_projections,journal_entries,billing_accounts TO exitbond_app;
GRANT SELECT,INSERT,UPDATE ON billing_accounts,billing_events TO exitbond_billing;
REVOKE ALL ON FUNCTION eb.binding_guard(),eb.valid_reserve(jsonb),eb.journal_guard(),eb.apply_chain_event(text,integer,text,numeric,text,text,integer,text,text,jsonb),eb.orphan_chain_after(integer,text,numeric),eb.refresh_chain_finality(integer,text,numeric,numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.apply_chain_event(text,integer,text,numeric,text,text,integer,text,text,jsonb),eb.orphan_chain_after(integer,text,numeric),eb.refresh_chain_finality(integer,text,numeric,numeric) TO exitbond_finance;
