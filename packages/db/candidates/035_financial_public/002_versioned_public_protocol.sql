-- Forward-only candidate correction; original035 candidate remains byte-for-byte unchanged.
-- A033 binary must not reinterpret workflow cases as financial liabilities.
ALTER FUNCTION eb.public_proof(text) RENAME TO public_proof_v2;
CREATE FUNCTION eb.public_proof(slug_value text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT eb.public_proof_v2(slug_value) $$;
REVOKE ALL ON FUNCTION eb.public_proof(text),eb.public_proof_v2(text) FROM PUBLIC,exitbond_app,exitbond_worker,exitbond_finance;
GRANT EXECUTE ON FUNCTION eb.public_proof_v2(text) TO exitbond_app;
