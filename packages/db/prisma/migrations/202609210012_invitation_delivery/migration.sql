CREATE TABLE invitation_deliveries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), invitation_id uuid NOT NULL UNIQUE REFERENCES invitations(id),
 organization_id uuid NOT NULL REFERENCES organizations(id), requested_by uuid NOT NULL REFERENCES users(id),
 token_ciphertext text, key_version integer NOT NULL DEFAULT 1 CHECK(key_version>0),
 state text NOT NULL DEFAULT 'PENDING' CHECK(state IN('PENDING','RUNNING','DELIVERED','FAILED','CANCELLED')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5), available_at timestamptz NOT NULL DEFAULT now(),
 lease_until timestamptz, last_error text, provider_message_id text, delivered_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE invitation_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitation_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY invitation_delivery_party ON invitation_deliveries USING(eb.role(organization_id) IN('vendor_owner','vendor_admin','customer_owner')) WITH CHECK(requested_by=eb.user_id() AND eb.role(organization_id) IN('vendor_owner','vendor_admin','customer_owner'));
GRANT SELECT,INSERT ON invitation_deliveries TO exitbond_app;
GRANT SELECT,UPDATE ON invitation_deliveries TO exitbond_worker;
GRANT SELECT ON invitations TO exitbond_worker;
CREATE INDEX invitation_delivery_due ON invitation_deliveries(state,available_at);
CREATE TABLE invitation_delivery_attempts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), delivery_id uuid NOT NULL REFERENCES invitation_deliveries(id),
 organization_id uuid NOT NULL REFERENCES organizations(id), attempt integer NOT NULL CHECK(attempt BETWEEN 1 AND 5),
 outcome text NOT NULL CHECK(outcome IN('DELIVERED','FAILED','CANCELLED')), occurred_at timestamptz NOT NULL DEFAULT now(),
 error_code text, UNIQUE(delivery_id,attempt)
);
ALTER TABLE invitation_delivery_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitation_delivery_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY invitation_delivery_attempt_party ON invitation_delivery_attempts USING(eb.role(organization_id) IN('vendor_owner','vendor_admin','customer_owner')) WITH CHECK(eb.role(organization_id) IN('vendor_owner','vendor_admin','customer_owner'));
GRANT SELECT ON invitation_delivery_attempts TO exitbond_app;
GRANT SELECT,INSERT ON invitation_delivery_attempts TO exitbond_worker;
CREATE FUNCTION eb.pending_invitation_deliveries() RETURNS TABLE(id uuid,requested_by uuid) LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$
 UPDATE invitation_deliveries d SET state='CANCELLED',token_ciphertext=NULL,last_error='INVITATION_OR_REQUESTER_REVOKED'
 WHERE d.state IN('PENDING','RUNNING') AND (NOT EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=d.organization_id AND m.user_id=d.requested_by AND m.revoked_at IS NULL AND NOT u.disabled AND m.role IN('vendor_owner','vendor_admin','customer_owner')) OR NOT EXISTS(SELECT 1 FROM invitations i WHERE i.id=d.invitation_id AND i.state='PENDING' AND i.expires_at>now()));
 UPDATE invitation_deliveries SET state=CASE WHEN attempts>=5 THEN 'FAILED' ELSE 'PENDING' END,lease_until=NULL,last_error='DELIVERY_LEASE_EXPIRED' WHERE state='RUNNING' AND lease_until<=now();
 SELECT d.id,d.requested_by FROM invitation_deliveries d WHERE d.state='PENDING' AND d.available_at<=now() ORDER BY d.available_at LIMIT 100;
$$;
REVOKE ALL ON FUNCTION eb.pending_invitation_deliveries() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.pending_invitation_deliveries() TO exitbond_worker;
