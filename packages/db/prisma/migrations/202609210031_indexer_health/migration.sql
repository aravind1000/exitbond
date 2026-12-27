-- FREEZE/READY: reviewed finance health controls. Apply only to explicit validation55440. No approval or health is seeded.
ALTER TABLE settlement_checks ADD COLUMN verified_terms_digest text,ADD COLUMN verified_terms_version integer,ADD COLUMN verified_asset jsonb;
CREATE TABLE indexer_health(
 chain_id integer NOT NULL,contract text NOT NULL,generation bigint NOT NULL DEFAULT 0,
 state text NOT NULL DEFAULT 'UNKNOWN' CHECK(state IN('UNKNOWN','VERIFYING','UNHEALTHY','HEALTHY')),
 recovery_since timestamptz NOT NULL DEFAULT clock_timestamp(),last_failure_at timestamptz,
 last_success_at timestamptz,error_code text,
 PRIMARY KEY(chain_id,contract),FOREIGN KEY(chain_id,contract) REFERENCES escrow_deployments,
 CHECK(error_code IS NULL OR error_code ~ '^[A-Z_]{3,80}$')
);
REVOKE ALL ON indexer_health FROM PUBLIC,exitbond_app,exitbond_worker,exitbond_finance;
CREATE FUNCTION eb.begin_indexer_health_check(chain integer,escrow text) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE result bigint;
BEGIN
 -- Persist BEFORE any RPC: a crash or failed failure-write cannot preserve a fresh PAID assertion.
 INSERT INTO indexer_health(chain_id,contract,generation,state) VALUES(chain,escrow,1,'VERIFYING')
 ON CONFLICT(chain_id,contract) DO UPDATE SET generation=indexer_health.generation+1,state='VERIFYING',recovery_since=CASE WHEN indexer_health.state='HEALTHY' THEN clock_timestamp() ELSE indexer_health.recovery_since END
 RETURNING generation INTO result;
 RETURN result;
END $$;
CREATE FUNCTION eb.fail_indexer_health(chain integer,escrow text,code text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF code IS NULL OR NOT(code=ANY(ARRAY['RPC_WRONG_NETWORK','RPC_FINALITY_DISAGREEMENT','RPC_CANONICAL_DISAGREEMENT','RPC_LOG_DISAGREEMENT','RPC_STATE_DISAGREEMENT','STALE_CHAIN_HEAD','INCONSISTENT_RPC_HEADS','REORG_EXCEEDS_RETAINED_HISTORY','ESCROW_BYTECODE_MISMATCH','ESCROW_INSOLVENT','SETTLEMENT_CONFIGURATION_MISMATCH','SETTLEMENT_RESERVE_MISMATCH','SETTLEMENT_RECONCILIATION_UNAVAILABLE','SETTLEMENT_INDEXING_UNAVAILABLE','TERMS_BINDING_MISMATCH'])) THEN RAISE EXCEPTION 'Invalid health error code'; END IF;
 INSERT INTO indexer_health(chain_id,contract,generation,state,last_failure_at,error_code)
 VALUES(chain,escrow,1,'UNHEALTHY',clock_timestamp(),code)
 ON CONFLICT(chain_id,contract) DO UPDATE SET generation=indexer_health.generation+1,state='UNHEALTHY',recovery_since=clock_timestamp(),last_failure_at=clock_timestamp(),error_code=excluded.error_code;
 INSERT INTO financial_audit(chain_id,contract,action,details) VALUES(chain,escrow,'INDEXER_UNHEALTHY',jsonb_build_object('code',code));
END $$;
CREATE FUNCTION eb.complete_indexer_health_check(chain integer,escrow text,expected_generation bigint) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE health indexer_health;
BEGIN
 SELECT * INTO health FROM indexer_health WHERE chain_id=chain AND contract=escrow FOR UPDATE;
 IF NOT FOUND OR health.generation<>expected_generation THEN RETURN false; END IF;
 -- A generation checked before a concurrent failure cannot clear that failure. Recovery requires
 -- canonical indexing plus a successful post-failure exact-block reserve comparison for EVERY binding.
 IF NOT EXISTS(SELECT 1 FROM chain_cursors c JOIN chain_blocks b ON(b.chain_id,b.contract,b.number,b.hash)=(c.chain_id,c.contract,c.block_number,c.block_hash) WHERE c.chain_id=chain AND c.contract=escrow AND b.canonical AND c.observed_at>=health.recovery_since) THEN RETURN false; END IF;
 IF EXISTS(
  SELECT 1 FROM escrow_bindings binding JOIN agreements agreement ON agreement.id=binding.agreement_id JOIN escrow_deployments deployment ON(deployment.chain_id,deployment.contract)=(binding.chain_id,binding.contract) LEFT JOIN LATERAL(SELECT * FROM settlement_checks checks WHERE checks.agreement_id=binding.agreement_id ORDER BY checks.observed_at DESC,checks.id DESC LIMIT 1) check_result ON true
  WHERE binding.chain_id=chain AND binding.contract=escrow AND
   (check_result.id IS NULL OR check_result.chain_id<>chain OR check_result.contract<>escrow OR check_result.status<>'MATCH' OR check_result.verified_terms_digest IS DISTINCT FROM binding.terms_digest OR check_result.verified_terms_version IS DISTINCT FROM agreement.version OR check_result.verified_asset IS DISTINCT FROM jsonb_build_object('chainId',chain,'token',deployment.token,'decimals',6) OR check_result.observed_at<health.recovery_since OR NOT EXISTS(SELECT 1 FROM chain_blocks b WHERE b.chain_id=chain AND b.contract=escrow AND b.number=check_result.block_number AND b.hash=check_result.block_hash AND b.canonical AND b.finality='FINALIZED'))
 ) THEN RETURN false; END IF;
 UPDATE indexer_health SET state='HEALTHY',last_success_at=clock_timestamp(),error_code=NULL WHERE chain_id=chain AND contract=escrow;
 IF health.state<>'HEALTHY' THEN INSERT INTO financial_audit(chain_id,contract,action,details) VALUES(chain,escrow,'INDEXER_HEALTH_RECONCILED',jsonb_build_object('generation',expected_generation)); END IF;
 RETURN true;
END $$;
CREATE FUNCTION eb.indexer_health_view(chain integer,escrow text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT coalesce((SELECT jsonb_build_object('state',state,'lastSuccessAt',last_success_at,'lastFailureAt',last_failure_at,'errorCode',error_code) FROM indexer_health WHERE chain_id=chain AND contract=escrow),jsonb_build_object('state','UNKNOWN','lastSuccessAt',NULL,'lastFailureAt',NULL,'errorCode',NULL))
$$;
CREATE FUNCTION eb.claim_chain_health(target uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT eb.indexer_health_view(b.chain_id,b.contract) FROM claims c JOIN escrow_bindings b ON b.agreement_id=c.agreement_id WHERE c.id=target AND eb.claim_access(target)
$$;
CREATE FUNCTION eb.agreement_indexer_evidence(target uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object('health',eb.indexer_health_view(b.chain_id,b.contract),'observedAt',c.observed_at) FROM agreements a LEFT JOIN escrow_bindings b ON b.agreement_id=a.id LEFT JOIN chain_cursors c ON(c.chain_id,c.contract)=(b.chain_id,b.contract) WHERE a.id=target AND eb.agreement_access(target)
$$;
ALTER FUNCTION eb.public_proof(text) RENAME TO public_proof_without_health_v1;
CREATE FUNCTION eb.public_proof(slug_value text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT CASE WHEN value->'chain' IS NULL OR value->'chain'='null'::jsonb THEN value ELSE jsonb_set(value,'{chain,health}',eb.indexer_health_view((value#>>'{chain,chainId}')::integer,value#>>'{chain,contract}')) END FROM(SELECT eb.public_proof_without_health_v1(slug_value) AS value) source
$$;
ALTER FUNCTION eb.finance_summary(uuid) RENAME TO finance_summary_without_health_v1;
CREATE FUNCTION eb.finance_summary(target uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT CASE WHEN value IS NULL THEN NULL ELSE value||jsonb_build_object('indexerHealth',eb.indexer_health_view((value->>'chainId')::integer,value->>'contract')) END FROM(SELECT eb.finance_summary_without_health_v1(target) AS value) source
$$;
REVOKE ALL ON FUNCTION eb.begin_indexer_health_check(integer,text),eb.fail_indexer_health(integer,text,text),eb.complete_indexer_health_check(integer,text,bigint),eb.indexer_health_view(integer,text),eb.claim_chain_health(uuid),eb.public_proof_without_health_v1(text),eb.public_proof(text),eb.finance_summary_without_health_v1(uuid),eb.finance_summary(uuid) FROM PUBLIC,exitbond_app,exitbond_worker,exitbond_finance;
GRANT EXECUTE ON FUNCTION eb.begin_indexer_health_check(integer,text),eb.fail_indexer_health(integer,text,text),eb.complete_indexer_health_check(integer,text,bigint) TO exitbond_finance;
GRANT EXECUTE ON FUNCTION eb.claim_chain_health(uuid),eb.public_proof(text),eb.finance_summary(uuid) TO exitbond_app;
REVOKE ALL ON FUNCTION eb.agreement_indexer_evidence(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.agreement_indexer_evidence(uuid) TO exitbond_app;
