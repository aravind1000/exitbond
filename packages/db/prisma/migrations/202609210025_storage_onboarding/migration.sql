-- Refuse ambiguous existing IDs. Never rewrite customer configuration or silently delete history.
DO $$BEGIN
 IF EXISTS(SELECT 1 FROM storage_connections WHERE kind='AWS_S3' GROUP BY configuration->>'externalId' HAVING count(*)>1) THEN RAISE EXCEPTION 'Duplicate storage external IDs require explicit data review; no configuration was rewritten';END IF;
 IF EXISTS(SELECT 1 FROM storage_connections WHERE kind='AWS_S3' AND(configuration->>'externalId' IS NULL OR configuration->>'externalId' !~ '^[a-f0-9-]{36}$')) THEN RAISE EXCEPTION 'Invalid historical storage external ID';END IF;
END $$;
CREATE UNIQUE INDEX storage_external_id_unique ON storage_connections((configuration->>'externalId')) WHERE kind='AWS_S3';
CREATE TABLE storage_onboarding_challenges(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES organizations(id),created_by uuid NOT NULL REFERENCES users(id),
 external_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
 consumed_connection_id uuid UNIQUE REFERENCES storage_connections(id),consumed_at timestamptz,
 CHECK(expires_at>created_at),CHECK((consumed_at IS NULL)=(consumed_connection_id IS NULL))
);
ALTER TABLE storage_onboarding_challenges ENABLE ROW LEVEL SECURITY;
CREATE POLICY storage_challenge_owner ON storage_onboarding_challenges FOR SELECT USING(eb.role(organization_id)='customer_owner');
GRANT SELECT ON storage_onboarding_challenges TO exitbond_app;
CREATE FUNCTION eb.begin_storage_onboarding(org uuid) RETURNS storage_onboarding_challenges LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE challenge storage_onboarding_challenges;BEGIN
 PERFORM 1 FROM organizations WHERE id=org AND kind='CUSTOMER' FOR UPDATE;
 IF NOT FOUND OR eb.role(org) IS DISTINCT FROM 'customer_owner' THEN RAISE EXCEPTION 'Customer owner required';END IF;
 IF (SELECT count(*) FROM storage_onboarding_challenges WHERE organization_id=org AND consumed_at IS NULL AND expires_at>now())>=10 THEN RAISE EXCEPTION 'Active storage onboarding quota exceeded';END IF;
 INSERT INTO storage_onboarding_challenges(organization_id,created_by) VALUES(org,eb.user_id()) RETURNING * INTO challenge;
 PERFORM eb.audit(org,'storage.onboarding_started',challenge.id::text,jsonb_build_object('expiresAt',challenge.expires_at));
 RETURN challenge;
END $$;
CREATE FUNCTION eb.consume_storage_onboarding(challenge_id uuid,cid uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE challenge storage_onboarding_challenges;connection_row storage_connections;BEGIN
 SELECT * INTO challenge FROM storage_onboarding_challenges WHERE id=challenge_id FOR UPDATE;
 SELECT * INTO connection_row FROM storage_connections WHERE id=cid FOR UPDATE;
 IF challenge.id IS NULL OR connection_row.id IS NULL OR eb.role(challenge.organization_id) IS DISTINCT FROM 'customer_owner' OR connection_row.organization_id<>challenge.organization_id OR connection_row.created_by<>eb.user_id() OR connection_row.kind<>'AWS_S3' OR (connection_row.configuration->>'externalId') IS DISTINCT FROM challenge.external_id::text OR challenge.consumed_at IS NOT NULL OR challenge.expires_at<=now() THEN RAISE EXCEPTION 'Storage onboarding challenge invalid, expired or already consumed';END IF;
 UPDATE storage_onboarding_challenges SET consumed_connection_id=cid,consumed_at=now() WHERE id=challenge.id;
 PERFORM eb.audit(challenge.organization_id,'storage.onboarding_consumed',cid::text,jsonb_build_object('challengeId',challenge.id));
END $$;
REVOKE ALL ON FUNCTION eb.begin_storage_onboarding(uuid),eb.consume_storage_onboarding(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.begin_storage_onboarding(uuid),eb.consume_storage_onboarding(uuid,uuid) TO exitbond_app;

ALTER TABLE storage_connections ADD COLUMN onboarding_challenge_id uuid UNIQUE REFERENCES storage_onboarding_challenges(id);
CREATE FUNCTION eb.enforce_storage_onboarding() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF TG_OP='INSERT' AND NEW.kind='AWS_S3' THEN
  IF NEW.onboarding_challenge_id IS NULL THEN RAISE EXCEPTION 'Server-issued onboarding challenge required';END IF;
  PERFORM eb.consume_storage_onboarding(NEW.onboarding_challenge_id,NEW.id);
 ELSIF TG_OP='UPDATE' AND(OLD.organization_id,OLD.created_by,OLD.kind,OLD.configuration,OLD.onboarding_challenge_id) IS DISTINCT FROM(NEW.organization_id,NEW.created_by,NEW.kind,NEW.configuration,NEW.onboarding_challenge_id) THEN RAISE EXCEPTION 'Storage identity/configuration is immutable; create a new authorized connection';END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER storage_onboarding_insert AFTER INSERT ON storage_connections FOR EACH ROW EXECUTE FUNCTION eb.enforce_storage_onboarding();
CREATE TRIGGER storage_configuration_immutable BEFORE UPDATE ON storage_connections FOR EACH ROW EXECUTE FUNCTION eb.enforce_storage_onboarding();
REVOKE ALL ON FUNCTION eb.enforce_storage_onboarding() FROM PUBLIC;
