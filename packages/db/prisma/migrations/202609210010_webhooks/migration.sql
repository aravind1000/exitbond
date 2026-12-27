DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='exitbond_webhook_worker') THEN CREATE ROLE exitbond_webhook_worker NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF; END $$;
GRANT USAGE ON SCHEMA public,eb TO exitbond_webhook_worker;
CREATE TABLE webhook_endpoints(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES organizations(id),created_by uuid NOT NULL REFERENCES users(id),
 url text NOT NULL CHECK(length(url)<=2048 AND url LIKE 'https://%'),event_types text[] NOT NULL CHECK(cardinality(event_types) BETWEEN 1 AND 5 AND event_types <@ ARRAY['agreement.drafted.v1','agreement.accepted.v1','recovery.requested.v1','claim.transitioned.v1','migration.transitioned.v1']),
 state text NOT NULL DEFAULT 'ACTIVE' CHECK(state IN('ACTIVE','REVOKED')),key_version integer NOT NULL DEFAULT 1 CHECK(key_version>0),key_ciphertext text NOT NULL,
 previous_version integer,previous_ciphertext text,previous_valid_until timestamptz,revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 created_at timestamptz NOT NULL DEFAULT now(),revoked_at timestamptz,
 CHECK((state='REVOKED')=(revoked_at IS NOT NULL)),
 CHECK((previous_version IS NULL AND previous_ciphertext IS NULL AND previous_valid_until IS NULL) OR (previous_version IS NOT NULL AND previous_ciphertext IS NOT NULL AND previous_valid_until IS NOT NULL))
);
CREATE INDEX webhook_org_index ON webhook_endpoints(organization_id,id);
CREATE TABLE webhook_deliveries(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),endpoint_id uuid NOT NULL REFERENCES webhook_endpoints(id),organization_id uuid NOT NULL REFERENCES organizations(id),
 event_id uuid NOT NULL,payload jsonb NOT NULL CHECK(octet_length(payload::text)<=131072),
 state text NOT NULL DEFAULT 'PENDING' CHECK(state IN('PENDING','LEASED','SUCCEEDED','DEAD')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),cycle_attempts integer NOT NULL DEFAULT 0 CHECK(cycle_attempts BETWEEN 0 AND 12),replays integer NOT NULL DEFAULT 0 CHECK(replays BETWEEN 0 AND 5),
 available_at timestamptz NOT NULL DEFAULT now(),lease_token uuid,lease_until timestamptz,last_status integer,last_error text,delivered_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(endpoint_id,event_id),CHECK((state='LEASED')=(lease_token IS NOT NULL AND lease_until IS NOT NULL)),
 CHECK(payload->>'id'=event_id::text AND payload->>'organizationId'=organization_id::text)
);
CREATE INDEX webhook_due ON webhook_deliveries(available_at,id) WHERE state IN('PENDING','LEASED');
CREATE INDEX webhook_history ON webhook_deliveries(endpoint_id,id);
CREATE TABLE webhook_attempts(
 delivery_id uuid NOT NULL REFERENCES webhook_deliveries(id),organization_id uuid NOT NULL REFERENCES organizations(id),attempt integer NOT NULL CHECK(attempt>0),event_id uuid NOT NULL,
 status integer,error_code text,elapsed_ms integer NOT NULL CHECK(elapsed_ms>=0),occurred_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(delivery_id,attempt)
);
CREATE FUNCTION eb.webhook_endpoint_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$ BEGIN
 IF (OLD.id,OLD.organization_id,OLD.created_by,OLD.url,OLD.event_types,OLD.created_at) IS DISTINCT FROM (NEW.id,NEW.organization_id,NEW.created_by,NEW.url,NEW.event_types,NEW.created_at) OR NEW.revision<>OLD.revision+1 OR OLD.state='REVOKED' THEN RAISE EXCEPTION 'Immutable webhook identity or invalid revision'; END IF;
 IF NEW.key_ciphertext IS DISTINCT FROM OLD.key_ciphertext AND NEW.key_version<>OLD.key_version+1 THEN RAISE EXCEPTION 'Key version must advance'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER webhook_endpoint_guard BEFORE UPDATE ON webhook_endpoints FOR EACH ROW EXECUTE FUNCTION eb.webhook_endpoint_guard();
CREATE FUNCTION eb.webhook_delivery_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$ BEGIN
 IF (OLD.id,OLD.organization_id,OLD.endpoint_id,OLD.event_id,OLD.payload,OLD.created_at) IS DISTINCT FROM (NEW.id,NEW.organization_id,NEW.endpoint_id,NEW.event_id,NEW.payload,NEW.created_at) OR NEW.attempts<OLD.attempts THEN RAISE EXCEPTION 'Webhook event identity and history are immutable'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER webhook_delivery_guard BEFORE UPDATE ON webhook_deliveries FOR EACH ROW EXECUTE FUNCTION eb.webhook_delivery_guard();
CREATE FUNCTION eb.enqueue_webhook_audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE event uuid; envelope jsonb; event_type text;
BEGIN
 event_type=NEW.action||'.v1';
 IF event_type NOT IN('agreement.drafted.v1','agreement.accepted.v1','recovery.requested.v1','claim.transitioned.v1','migration.transitioned.v1') THEN RETURN NEW; END IF;
 event=gen_random_uuid();
 envelope=jsonb_build_object('id',event,'version',1,'organizationId',NEW.organization_id,'type',event_type,'occurredAt',to_char(NEW.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'data',jsonb_build_object('resourceId',NEW.target_id));
 INSERT INTO webhook_deliveries(endpoint_id,organization_id,event_id,payload) SELECT id,organization_id,event,envelope FROM webhook_endpoints WHERE organization_id=NEW.organization_id AND state='ACTIVE' AND event_type=ANY(event_types);
 RETURN NEW;
END $$;
CREATE TRIGGER audit_webhook_outbox AFTER INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION eb.enqueue_webhook_audit();
REVOKE ALL ON FUNCTION eb.webhook_endpoint_guard(),eb.webhook_delivery_guard(),eb.enqueue_webhook_audit() FROM PUBLIC;
ALTER TABLE webhook_endpoints ENABLE ROW LEVEL SECURITY; ALTER TABLE webhook_endpoints FORCE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY; ALTER TABLE webhook_deliveries FORCE ROW LEVEL SECURITY;
ALTER TABLE webhook_attempts ENABLE ROW LEVEL SECURITY; ALTER TABLE webhook_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY webhook_endpoint_org ON webhook_endpoints TO exitbond_app USING(eb.role(organization_id) IN('vendor_owner','vendor_admin','customer_owner')) WITH CHECK(eb.role(organization_id) IN('vendor_owner','vendor_admin','customer_owner'));
CREATE POLICY webhook_delivery_org ON webhook_deliveries TO exitbond_app USING(eb.role(organization_id) IN('vendor_owner','vendor_admin','customer_owner'));
CREATE POLICY webhook_attempt_org ON webhook_attempts FOR SELECT TO exitbond_app USING(eb.role(organization_id) IN('vendor_owner','vendor_admin','customer_owner'));
CREATE POLICY webhook_endpoint_worker ON webhook_endpoints FOR SELECT TO exitbond_webhook_worker USING(true);
CREATE POLICY webhook_delivery_worker ON webhook_deliveries TO exitbond_webhook_worker USING(true) WITH CHECK(true);
CREATE POLICY webhook_attempt_worker ON webhook_attempts TO exitbond_webhook_worker USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON webhook_endpoints TO exitbond_app;
GRANT UPDATE(state,key_version,key_ciphertext,previous_version,previous_ciphertext,previous_valid_until,revision,revoked_at) ON webhook_endpoints TO exitbond_app;
GRANT SELECT ON webhook_deliveries,webhook_attempts TO exitbond_app;
GRANT UPDATE(state,cycle_attempts,replays,available_at,last_error) ON webhook_deliveries TO exitbond_app;
GRANT SELECT ON webhook_endpoints,webhook_deliveries,webhook_attempts TO exitbond_webhook_worker;
GRANT UPDATE(state,attempts,cycle_attempts,available_at,lease_token,lease_until,last_status,last_error,delivered_at) ON webhook_deliveries TO exitbond_webhook_worker;
GRANT INSERT ON webhook_attempts TO exitbond_webhook_worker;
