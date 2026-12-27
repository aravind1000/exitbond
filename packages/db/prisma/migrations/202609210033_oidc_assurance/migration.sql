-- FROZEN2026-09-21 after transactional preflight: server-bound assurance; never rewrite applied bytes.
ALTER TABLE oidc_flows ADD COLUMN expected_acr text CHECK(expected_acr IN('0','2'));
ALTER TABLE oidc_flows ADD COLUMN requested_at timestamptz;
ALTER TABLE oidc_flows ADD CONSTRAINT oidc_assurance_binding CHECK((expected_acr IS NULL)=(requested_at IS NULL));

CREATE FUNCTION eb.save_assured_oidc_flow(state text,browser text,nonce_value text,verifier_value text,required_acr text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF session_user<>'exitbond_app' OR required_acr NOT IN('0','2') OR required_acr IS NULL THEN RAISE EXCEPTION 'Authentication service policy required';END IF;
 INSERT INTO oidc_flows(state_hash,browser_hash,nonce,verifier,expires_at,expected_acr,requested_at)
 VALUES(state,browser,nonce_value,verifier_value,now()+interval '10 minutes',required_acr,now());
END $$;
CREATE FUNCTION eb.consume_assured_oidc_flow(state text,browser text) RETURNS TABLE(nonce text,verifier text,expected_acr text,requested_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF session_user<>'exitbond_app' THEN RAISE EXCEPTION 'Authentication service required';END IF;
 RETURN QUERY DELETE FROM oidc_flows f WHERE f.state_hash=state AND f.browser_hash=browser AND f.expires_at>now()
 AND f.expected_acr IS NOT NULL AND f.requested_at IS NOT NULL RETURNING f.nonce,f.verifier,f.expected_acr,f.requested_at;
END $$;
REVOKE ALL ON FUNCTION eb.save_assured_oidc_flow(text,text,text,text,text),eb.consume_assured_oidc_flow(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.save_assured_oidc_flow(text,text,text,text,text),eb.consume_assured_oidc_flow(text,text) TO exitbond_app;
-- An older image must not continue an assurance-unbound login after this security migration.
-- Existing sessions retain their normal expiry/revocation; unknown/legacy pending flows fail closed and restart login.
REVOKE EXECUTE ON FUNCTION eb.save_oidc_flow(text,text,text,text),eb.consume_oidc_flow(text,text) FROM exitbond_app,exitbond_worker;

-- Preserve historical assurance flags and ordinary identity sessions, but do not honor legacy MFA for sensitive authorization.
ALTER TABLE sessions ADD COLUMN assurance_policy text NOT NULL DEFAULT 'LEGACY' CHECK(assurance_policy IN('LEGACY','OIDC_REGISTRATION_V1','OIDC_ACR2_V1'));
CREATE OR REPLACE FUNCTION eb.lookup_session(token text) RETURNS TABLE(session_id uuid,user_id uuid,csrf_token text,idp_sid text,auth_time timestamptz,mfa boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT s.id,s.user_id,s.csrf_token,s.idp_sid,s.auth_time,(s.mfa AND s.assurance_policy='OIDC_ACR2_V1') FROM sessions s JOIN users u ON u.id=s.user_id
 WHERE s.token_hash=token AND s.revoked_at IS NULL AND s.expires_at>now() AND NOT u.disabled $$;
CREATE FUNCTION eb.establish_assured_session(subject_value text,email_value text,token text,csrf text,sid text,authentication_time timestamptz,mfa_value boolean,agent text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE uid uuid;BEGIN
 uid:=eb.establish_session(subject_value,email_value,token,csrf,sid,authentication_time,mfa_value,agent);
 UPDATE sessions SET assurance_policy=CASE WHEN mfa_value THEN 'OIDC_ACR2_V1' ELSE 'OIDC_REGISTRATION_V1' END WHERE token_hash=token AND user_id=uid;
 RETURN uid;
END $$;
REVOKE ALL ON FUNCTION eb.establish_assured_session(text,text,text,text,text,timestamptz,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.establish_assured_session(text,text,text,text,text,timestamptz,boolean,text) TO exitbond_app;
REVOKE EXECUTE ON FUNCTION eb.establish_session(text,text,text,text,text,timestamptz,boolean,text) FROM exitbond_app,exitbond_worker;
