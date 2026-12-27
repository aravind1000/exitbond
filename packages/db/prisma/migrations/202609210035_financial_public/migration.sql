-- Active migration035: reviewed ordered financial binding and public protocol v2.
-- Composed from immutable candidate parts listed below; the historical comments
-- inside those parts describe their earlier isolated-candidate stage, not this release.
-- Part001 SHA256 91137079c23854d2ff345ed1126ea68e2c72a3ecdf15d098879a405ac3d3492d
-- Part002 SHA256 302f41260cc1db02e98801d3de3b604a1229e3f701956a944ac6633ec192d037
-- Apply atomically through the checksum migration runner after034. Old033 API
-- public proof execution is intentionally denied; do not regrant for rollback.

-- CANDIDATE035 ONLY. This ignored draft is not an ordered release migration and034 is absent.
-- Immutable source-bound transaction envelopes; no wallet key, signature or private document material.
CREATE TABLE financial_transaction_envelopes(
 intent_id uuid NOT NULL REFERENCES financial_transaction_intents(id),transaction_hash text NOT NULL CHECK(transaction_hash ~ '^0x[0-9a-f]{64}$'),
 agreement_id uuid NOT NULL REFERENCES agreements(id),action text NOT NULL,chain_id integer NOT NULL,contract text NOT NULL,
 original_hash text NOT NULL CHECK(original_hash ~ '^0x[0-9a-f]{64}$'),envelope jsonb NOT NULL,recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(intent_id,transaction_hash),FOREIGN KEY(chain_id,contract) REFERENCES escrow_deployments
);
ALTER TABLE financial_transaction_envelopes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON financial_transaction_envelopes FROM PUBLIC,exitbond_app,exitbond_worker,exitbond_finance;
CREATE FUNCTION eb.immutable_transaction_envelope() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN RAISE EXCEPTION 'Transaction envelopes are append-only'; END $$;
CREATE TRIGGER immutable_transaction_envelope BEFORE UPDATE OR DELETE ON financial_transaction_envelopes FOR EACH ROW EXECUTE FUNCTION eb.immutable_transaction_envelope();
CREATE FUNCTION eb.retain_financial_transaction_envelope(target uuid,agreement uuid,intent_action text,chain integer,escrow text,original text,observed jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE intent financial_transaction_intents; registration financial_registrations; prior financial_transaction_envelopes;
BEGIN
 SELECT * INTO intent FROM financial_transaction_intents WHERE id=target FOR UPDATE;
 SELECT * INTO registration FROM financial_registrations WHERE agreement_id=agreement;
 IF intent.id IS NULL OR registration.id IS NULL OR intent.agreement_id IS DISTINCT FROM agreement OR intent.action IS DISTINCT FROM intent_action OR registration.chain_id IS DISTINCT FROM chain OR registration.contract IS DISTINCT FROM escrow OR original IS NULL OR intent.transaction_hash IS DISTINCT FROM original THEN RAISE EXCEPTION 'Transaction envelope binding mismatch'; END IF;
 IF jsonb_typeof(observed) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Invalid verified transaction envelope'; END IF;
 IF NOT coalesce((SELECT count(*) FROM jsonb_object_keys(observed))=8 AND (observed ?& ARRAY['version','chainId','hash','nonce','from','to','value','dataDigest']) AND (observed->'version')='1'::jsonb AND (observed->'chainId')=to_jsonb(chain)
  AND jsonb_typeof(observed->'hash')='string' AND (observed->>'hash') ~ '^0x[0-9a-f]{64}$'
  AND jsonb_typeof(observed->'nonce')='string' AND (observed->>'nonce') ~ '^(0|[1-9][0-9]{0,15})$'
  AND jsonb_typeof(observed->'from')='string' AND (observed->>'from') ~ '^0x[0-9a-f]{40}$'
  AND jsonb_typeof(observed->'to')='string' AND (observed->>'to') ~ '^0x[0-9a-f]{40}$'
  AND (observed->'value')='"0"'::jsonb AND jsonb_typeof(observed->'dataDigest')='string' AND (observed->>'dataDigest') ~ '^0x[0-9a-f]{64}$',false) THEN RAISE EXCEPTION 'Invalid verified transaction envelope'; END IF;
 IF (observed->>'nonce')::numeric>9007199254740991 THEN RAISE EXCEPTION 'Unsafe transaction nonce'; END IF;
 IF (observed->>'hash')<>original AND (observed->>'hash') IS DISTINCT FROM intent.replacement_hash THEN RAISE EXCEPTION 'Unrecorded transaction envelope hash'; END IF;
 IF (observed->>'from') IS DISTINCT FROM lower(intent.preview->>'from') OR (observed->>'to') IS DISTINCT FROM lower(intent.preview->>'to') OR (observed->>'value') IS DISTINCT FROM (intent.preview->>'value') OR (observed->>'dataDigest') IS DISTINCT FROM ('0x'||encode(sha256(decode(substr(intent.preview->>'data',3),'hex')),'hex')) THEN RAISE EXCEPTION 'Transaction envelope economic payload mismatch'; END IF;
 SELECT * INTO prior FROM financial_transaction_envelopes WHERE intent_id=target AND transaction_hash=(observed->>'hash');
 IF FOUND THEN
  IF prior.agreement_id<>agreement OR prior.action<>intent_action OR prior.chain_id<>chain OR prior.contract<>escrow OR prior.original_hash<>original OR prior.envelope<>observed THEN RAISE EXCEPTION 'Conflicting immutable transaction envelope'; END IF;
  RETURN;
 END IF;
 INSERT INTO financial_transaction_envelopes(intent_id,transaction_hash,agreement_id,action,chain_id,contract,original_hash,envelope) VALUES(target,observed->>'hash',agreement,intent_action,chain,escrow,original,observed);
 INSERT INTO financial_audit(chain_id,contract,action,details) VALUES(chain,escrow,'TRANSACTION_ENVELOPE_RETAINED',jsonb_build_object('intentId',target,'transactionHash',observed->>'hash','source','DUAL_RPC_VERIFIED_TRANSACTION_ENVELOPE_V1'));
END $$;
CREATE FUNCTION eb.financial_transaction_envelope(target uuid,agreement uuid,intent_action text,chain integer,escrow text,original text,observed_hash text) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE intent financial_transaction_intents; registration financial_registrations; retained financial_transaction_envelopes;
BEGIN
 SELECT * INTO intent FROM financial_transaction_intents WHERE id=target;
 SELECT * INTO registration FROM financial_registrations WHERE agreement_id=agreement;
 IF intent.id IS NULL OR registration.id IS NULL OR intent.agreement_id IS DISTINCT FROM agreement OR intent.action IS DISTINCT FROM intent_action OR registration.chain_id IS DISTINCT FROM chain OR registration.contract IS DISTINCT FROM escrow OR original IS NULL OR intent.transaction_hash IS DISTINCT FROM original THEN RAISE EXCEPTION 'Transaction envelope binding mismatch'; END IF;
 SELECT * INTO retained FROM financial_transaction_envelopes WHERE intent_id=target AND transaction_hash=observed_hash;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF retained.agreement_id IS DISTINCT FROM agreement OR retained.action IS DISTINCT FROM intent_action OR retained.chain_id IS DISTINCT FROM chain OR retained.contract IS DISTINCT FROM escrow OR retained.original_hash IS DISTINCT FROM original THEN RAISE EXCEPTION 'Conflicting immutable transaction envelope'; END IF;
 RETURN jsonb_build_object('source','DUAL_RPC_VERIFIED_TRANSACTION_ENVELOPE_V1','intentId',target,'agreementId',agreement,'action',intent_action,'originalHash',original,'envelope',retained.envelope);
END $$;
REVOKE ALL ON FUNCTION eb.immutable_transaction_envelope(),eb.retain_financial_transaction_envelope(uuid,uuid,text,integer,text,text,jsonb),eb.financial_transaction_envelope(uuid,uuid,text,integer,text,text,text) FROM PUBLIC,exitbond_app,exitbond_worker;
GRANT EXECUTE ON FUNCTION eb.retain_financial_transaction_envelope(uuid,uuid,text,integer,text,text,jsonb),eb.financial_transaction_envelope(uuid,uuid,text,integer,text,text,text) TO exitbond_finance;

-- Public workflow FINAL means business decision/appeal finality, never proof of payment.
-- Canonical buckets are read only from exact bound reconciliation evidence, never case_data.PAID.
ALTER FUNCTION eb.public_proof(text) RENAME TO public_proof_without_canonical_liabilities_v1;
CREATE FUNCTION eb.public_proof(slug_value text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT base.value||jsonb_build_object('projectionVersion',2,
  'workflowOpenCases',(SELECT count(*)::text FROM claims cl WHERE cl.agreement_id=p.agreement_id AND cl.state NOT IN('DRAFT','WITHDRAWN','FINAL')),
  'openClaims',(SELECT count(*)::text FROM claims cl WHERE cl.agreement_id=p.agreement_id AND cl.state NOT IN('DRAFT','WITHDRAWN','FINAL')),
  'canonicalLiabilities',CASE WHEN verification.id IS NULL THEN NULL ELSE jsonb_build_object(
    'buckets',verification.actual_buckets,'blockNumber',verification.block_number::text,'blockHash',verification.block_hash,'observedAt',verification.observed_at,
    'canonical',coalesce(block.canonical,false),'finality',block.finality,
    'asset',verification.verified_asset,'termsVersion',verification.verified_terms_version,
    'exactBinding',verification.verified_terms_digest=binding.terms_digest AND verification.verified_terms_version=a.version AND verification.verified_asset=jsonb_build_object('chainId',binding.chain_id,'token',deployment.token,'decimals',6)
   ) END)
 FROM(SELECT eb.public_proof_without_canonical_liabilities_v1(slug_value) AS value)base
 JOIN public_proofs p ON p.slug=slug_value AND p.state='PUBLISHED'
 JOIN agreements a ON a.id=p.agreement_id AND a.terms_digest=p.terms_digest
 LEFT JOIN escrow_bindings binding ON binding.agreement_id=a.id
 LEFT JOIN escrow_deployments deployment ON(deployment.chain_id,deployment.contract)=(binding.chain_id,binding.contract)
 LEFT JOIN LATERAL(SELECT * FROM settlement_checks checks WHERE checks.agreement_id=a.id AND checks.chain_id=binding.chain_id AND checks.contract=binding.contract AND checks.status='MATCH' ORDER BY checks.observed_at DESC,checks.id DESC LIMIT 1)verification ON true
 LEFT JOIN chain_blocks block ON(block.chain_id,block.contract,block.number,block.hash)=(verification.chain_id,verification.contract,verification.block_number,verification.block_hash)
 WHERE base.value IS NOT NULL
$$;
REVOKE ALL ON FUNCTION eb.public_proof_without_canonical_liabilities_v1(text),eb.public_proof(text) FROM PUBLIC,exitbond_app,exitbond_worker,exitbond_finance;
GRANT EXECUTE ON FUNCTION eb.public_proof(text) TO exitbond_app;

-- Forward-only candidate correction; original035 candidate remains byte-for-byte unchanged.
-- A033 binary must not reinterpret workflow cases as financial liabilities.
ALTER FUNCTION eb.public_proof(text) RENAME TO public_proof_v2;
CREATE FUNCTION eb.public_proof(slug_value text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT eb.public_proof_v2(slug_value) $$;
REVOKE ALL ON FUNCTION eb.public_proof(text),eb.public_proof_v2(text) FROM PUBLIC,exitbond_app,exitbond_worker,exitbond_finance;
GRANT EXECUTE ON FUNCTION eb.public_proof_v2(text) TO exitbond_app;
