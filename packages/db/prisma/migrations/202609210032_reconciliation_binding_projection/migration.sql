-- FREEZE/READY: bounded observer metadata only; no broad agreement read grant.
CREATE FUNCTION eb.reconciliation_bindings(escrow text,minimum_age_seconds integer,chain integer)
RETURNS TABLE(agreement_id uuid,onchain_agreement text,terms_digest text,version integer,token text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF chain IS NULL OR chain NOT IN(31337,84532,8453) OR escrow IS NULL OR escrow !~ '^0x[0-9a-f]{40}$' OR minimum_age_seconds IS NULL OR minimum_age_seconds<0 OR minimum_age_seconds>86400 THEN RAISE EXCEPTION 'Invalid reconciliation scope'; END IF;
 RETURN QUERY SELECT b.agreement_id,b.onchain_agreement,b.terms_digest,a.version,d.token
 FROM escrow_bindings b JOIN agreements a ON a.id=b.agreement_id JOIN escrow_deployments d ON(d.chain_id,d.contract)=(b.chain_id,b.contract)
 LEFT JOIN LATERAL(SELECT max(checks.observed_at) AS last_check FROM settlement_checks checks WHERE checks.agreement_id=b.agreement_id)c ON true
 WHERE b.chain_id=chain AND b.contract=escrow AND(c.last_check IS NULL OR c.last_check<now()-minimum_age_seconds*interval '1 second')
 ORDER BY c.last_check NULLS FIRST,b.agreement_id LIMIT 100;
END $$;
REVOKE ALL ON FUNCTION eb.reconciliation_bindings(text,integer,integer) FROM PUBLIC,exitbond_app,exitbond_worker;
GRANT EXECUTE ON FUNCTION eb.reconciliation_bindings(text,integer,integer) TO exitbond_finance;
