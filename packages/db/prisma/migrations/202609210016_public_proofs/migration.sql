-- Customer-controlled public projection; never grants anonymous access to tenant tables.
ALTER TABLE chain_cursors ADD COLUMN observed_at timestamptz;
CREATE FUNCTION eb.cursor_observed() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$ BEGIN NEW.observed_at:=clock_timestamp(); RETURN NEW; END $$;
CREATE TRIGGER cursor_observed BEFORE INSERT OR UPDATE ON chain_cursors FOR EACH ROW EXECUTE FUNCTION eb.cursor_observed();
CREATE TABLE public_proofs(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), agreement_id uuid NOT NULL REFERENCES agreements(id),
 slug text UNIQUE NOT NULL CHECK(slug ~ '^[A-Za-z0-9_-]{32}$'), terms_digest text NOT NULL CHECK(terms_digest ~ '^[a-f0-9]{64}$'),
 label text NOT NULL CHECK(length(label) BETWEEN 3 AND 80), scope_summary text NOT NULL CHECK(length(scope_summary) BETWEEN 20 AND 600),
 exclusions text[] NOT NULL CHECK(cardinality(exclusions) BETWEEN 1 AND 30), allowed_origins text[] NOT NULL CHECK(cardinality(allowed_origins) BETWEEN 1 AND 10),
 state text NOT NULL DEFAULT 'PUBLISHED' CHECK(state IN ('PUBLISHED','REVOKED')),
 consented_by uuid NOT NULL REFERENCES users(id), consented_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz,
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0)
);
CREATE UNIQUE INDEX one_published_proof ON public_proofs(agreement_id) WHERE state='PUBLISHED';
ALTER TABLE public_proofs ENABLE ROW LEVEL SECURITY;
CREATE POLICY proof_read ON public_proofs FOR SELECT TO exitbond_app USING(eb.agreement_access(agreement_id));
CREATE POLICY proof_create ON public_proofs FOR INSERT TO exitbond_app WITH CHECK(consented_by=eb.user_id() AND EXISTS(SELECT 1 FROM agreements a WHERE a.id=agreement_id AND eb.role(a.customer_id)='customer_owner' AND a.terms_digest=public_proofs.terms_digest));
CREATE POLICY proof_update ON public_proofs FOR UPDATE TO exitbond_app USING(EXISTS(SELECT 1 FROM agreements a WHERE a.id=agreement_id AND eb.role(a.customer_id)='customer_owner'));
GRANT SELECT,INSERT ON public_proofs TO exitbond_app;
GRANT UPDATE(state,revoked_at,revision) ON public_proofs TO exitbond_app;
CREATE FUNCTION eb.public_proof(slug_value text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object(
 'slug',p.slug,'label',p.label,'scopeSummary',p.scope_summary,'exclusions',p.exclusions,'allowedOrigins',p.allowed_origins,'consentedAt',p.consented_at,
 'acceptance',a.acceptance,'financialStatus',a.financial_status,'reserveCap',a.reserve_cap::text,'finalizedAllocation',a.finalized_allocation::text,
 'coverageStart',a.coverage_start,'coverageEnd',a.coverage_end,'noticeDeadline',a.notice_deadline,'recoveryHealth',a.recovery_status,
 'chain',CASE WHEN b.agreement_id IS NULL THEN NULL ELSE jsonb_build_object('chainId',b.chain_id,'contract',b.contract,'agreementReference',b.onchain_agreement,'token',d.token,'observedAt',c.observed_at,'indexedBlock',c.block_number::text,'indexedBlockHash',c.block_hash) END,
 'snapshot',CASE WHEN s.id IS NULL THEN NULL ELSE jsonb_build_object('state',s.state,'createdAt',s.created_at,'reportResult',coalesce(s.report->'report'->>'result',s.report->>'result'),'completedAt',coalesce(s.report->'report'->>'completedAt',s.report->>'completedAt'),'expiresAt',coalesce(s.report->'report'->>'expiresAt',s.report->>'expiresAt'),'signed',s.report ? 'signatureBase64') END,
 'openClaims',(SELECT count(*) FROM claims cl WHERE cl.agreement_id=a.id AND cl.state NOT IN ('DRAFT','WITHDRAWN') AND coalesce(cl.case_data->>'settlement','')<>'PAID')::text
 ) FROM public_proofs p JOIN agreements a ON a.id=p.agreement_id AND a.terms_digest=p.terms_digest
 LEFT JOIN escrow_bindings b ON b.agreement_id=a.id LEFT JOIN escrow_deployments d ON (d.chain_id,d.contract)=(b.chain_id,b.contract)
 LEFT JOIN chain_cursors c ON (c.chain_id,c.contract)=(b.chain_id,b.contract)
 LEFT JOIN LATERAL(SELECT state,created_at,report,id FROM snapshots WHERE agreement_id=a.id AND state<>'DELETED' ORDER BY created_at DESC LIMIT 1)s ON true
 WHERE p.slug=slug_value AND p.state='PUBLISHED'
$$;
REVOKE ALL ON FUNCTION eb.public_proof(text),eb.cursor_observed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.public_proof(text) TO exitbond_app;
