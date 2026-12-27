-- Controlled need-to-know access, empty by default. Support/security titles grant no tenant financial access.
CREATE TABLE finance_operations_grants(user_id uuid NOT NULL REFERENCES users(id),agreement_id uuid NOT NULL REFERENCES agreements(id),review_reference text NOT NULL CHECK(length(review_reference)>10),valid_until timestamptz NOT NULL,revoked_at timestamptz,PRIMARY KEY(user_id,agreement_id));
ALTER TABLE finance_operations_grants ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION eb.finance_access(target uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT eb.agreement_access(target) OR EXISTS(SELECT 1 FROM finance_operations_grants g JOIN users u ON u.id=g.user_id WHERE g.user_id=eb.user_id() AND g.agreement_id=target AND g.revoked_at IS NULL AND g.valid_until>now() AND NOT u.disabled) $$;
REVOKE ALL ON FUNCTION eb.finance_access(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.finance_access(uuid) TO exitbond_app;
CREATE POLICY journal_controlled_ops ON journal_entries FOR SELECT TO exitbond_app USING(agreement_id IS NOT NULL AND eb.finance_access(agreement_id));
CREATE POLICY projection_controlled_ops ON financial_projections FOR SELECT TO exitbond_app USING(eb.finance_access(agreement_id));
CREATE TABLE settlement_checks(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),agreement_id uuid NOT NULL REFERENCES agreements(id),chain_id integer NOT NULL CHECK(chain_id=84532),contract text NOT NULL,observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),block_number numeric(78,0),block_hash text,status text NOT NULL CHECK(status IN('MATCH','MISMATCH','UNAVAILABLE')),expected_buckets jsonb CHECK(expected_buckets IS NULL OR eb.valid_reserve(expected_buckets)),actual_buckets jsonb CHECK(actual_buckets IS NULL OR eb.valid_reserve(actual_buckets)),error_code text CHECK(error_code IS NULL OR error_code ~ '^[A-Z_]{3,80}$'),FOREIGN KEY(chain_id,contract) REFERENCES escrow_deployments, CHECK((status IN('MATCH','MISMATCH') AND block_number IS NOT NULL AND block_hash IS NOT NULL AND expected_buckets IS NOT NULL AND actual_buckets IS NOT NULL) OR (status='UNAVAILABLE' AND error_code IS NOT NULL)));
CREATE INDEX settlement_checks_agreement_time ON settlement_checks(agreement_id,observed_at DESC);
ALTER TABLE settlement_checks ENABLE ROW LEVEL SECURITY;
CREATE POLICY checks_service ON settlement_checks TO exitbond_finance USING(true) WITH CHECK(true);
CREATE POLICY checks_access ON settlement_checks FOR SELECT TO exitbond_app USING(eb.finance_access(agreement_id));
GRANT SELECT,INSERT ON settlement_checks TO exitbond_finance;GRANT SELECT ON settlement_checks TO exitbond_app;
CREATE FUNCTION eb.finance_summary(target uuid) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE result jsonb;
BEGIN
 IF NOT eb.finance_access(target) THEN RETURN NULL; END IF;
 SELECT jsonb_build_object('agreementId',a.id,'vendorId',a.vendor_id,'customerId',a.customer_id,'financialStatus',a.financial_status,'finalizedAllocation',a.finalized_allocation::text,'reserveCap',a.reserve_cap::text,'termsDigest',a.terms_digest,'chainId',b.chain_id,'contract',b.contract,'onchainAgreement',b.onchain_agreement,'codeHash',d.code_hash,'deploymentReview',d.review_reference,'buckets',p.buckets,'projectionAt',p.updated_at,'cursorBlock',c.block_number::text,'cursorHash',c.block_hash,'cursorObservedAt',c.observed_at) INTO result FROM agreements a LEFT JOIN escrow_bindings b ON b.agreement_id=a.id LEFT JOIN escrow_deployments d ON d.chain_id=b.chain_id AND d.contract=b.contract LEFT JOIN financial_projections p ON p.agreement_id=a.id LEFT JOIN chain_cursors c ON c.chain_id=b.chain_id AND c.contract=b.contract WHERE a.id=target;
 RETURN result;
END $$;
CREATE FUNCTION eb.finance_events(target uuid,after_key text,maximum integer) RETURNS SETOF jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF maximum NOT BETWEEN 1 AND 101 THEN RAISE EXCEPTION 'Invalid page limit';END IF;
 IF NOT eb.finance_access(target) THEN RETURN;END IF;
 RETURN QUERY SELECT jsonb_build_object('id',e.event_key,'name',e.name,'transactionHash',e.transaction_hash,'blockNumber',e.block_number::text,'blockHash',e.block_hash,'logIndex',e.log_index,'canonical',e.canonical,'activation',e.activation,'finality',b.finality,'recordedAt',e.recorded_at) FROM chain_events e JOIN chain_blocks b ON b.chain_id=e.chain_id AND b.contract=e.contract AND b.hash=e.block_hash WHERE e.agreement_id=target AND (after_key IS NULL OR e.event_key>after_key) ORDER BY e.event_key LIMIT maximum;
END $$;
REVOKE ALL ON FUNCTION eb.finance_summary(uuid),eb.finance_events(uuid,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.finance_summary(uuid),eb.finance_events(uuid,text,integer) TO exitbond_app;
-- No UPDATE/DELETE privilege is granted for check evidence; corrections append a new observation.
