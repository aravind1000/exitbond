CREATE TABLE invitations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES organizations(id),email text NOT NULL,role text NOT NULL CHECK(role IN ('vendor_admin','vendor_operator','customer_member')),token_hash text NOT NULL UNIQUE,created_by uuid NOT NULL REFERENCES users(id),state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','ACCEPTED','REVOKED','EXPIRED')),expires_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),accepted_by uuid REFERENCES users(id),accepted_at timestamptz);
CREATE UNIQUE INDEX invitation_pending_email ON invitations(organization_id,lower(email)) WHERE state='PENDING';
CREATE TABLE ownership_transfers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES organizations(id),from_user_id uuid NOT NULL REFERENCES users(id),to_user_id uuid NOT NULL REFERENCES users(id),state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','ACCEPTED','CANCELLED','EXPIRED')),created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',accepted_at timestamptz,CHECK(from_user_id<>to_user_id));
CREATE UNIQUE INDEX ownership_transfer_pending ON ownership_transfers(organization_id) WHERE state='PENDING';
CREATE TABLE account_deletion_requests(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid NOT NULL UNIQUE REFERENCES users(id),state text NOT NULL DEFAULT 'ACCESS_REVOKED_PENDING_RETENTION_REVIEW' CHECK(state IN ('ACCESS_REVOKED_PENDING_RETENTION_REVIEW','RETENTION_HOLD','COMPLETED')),requested_at timestamptz NOT NULL DEFAULT now(),completed_at timestamptz);
CREATE TABLE security_events(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor_id uuid REFERENCES users(id),action text NOT NULL,details jsonb NOT NULL DEFAULT '{}'::jsonb,occurred_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;ALTER TABLE ownership_transfers ENABLE ROW LEVEL SECURITY;ALTER TABLE account_deletion_requests ENABLE ROW LEVEL SECURITY;ALTER TABLE security_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY invitations_admin ON invitations FOR SELECT USING(eb.role(organization_id) IN ('vendor_owner','vendor_admin','customer_owner'));
CREATE POLICY transfers_party ON ownership_transfers FOR SELECT USING(eb.member(organization_id) AND eb.user_id() IN (from_user_id,to_user_id));
CREATE POLICY deletion_self ON account_deletion_requests FOR SELECT USING(user_id=eb.user_id());
CREATE POLICY security_self ON security_events FOR SELECT USING(actor_id=eb.user_id());
CREATE FUNCTION eb.invite_member(org uuid,target_email text,member_role text,invitation_hash text,expiry timestamptz) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE invitation uuid; org_kind text; BEGIN
 IF eb.role(org) NOT IN ('vendor_owner','vendor_admin','customer_owner') OR eb.role(org) IS NULL THEN RAISE EXCEPTION 'Membership management denied';END IF;
 SELECT kind INTO org_kind FROM organizations WHERE id=org FOR UPDATE;
 IF NOT ((org_kind='VENDOR' AND member_role IN ('vendor_admin','vendor_operator')) OR (org_kind='CUSTOMER' AND member_role='customer_member')) THEN RAISE EXCEPTION 'Invalid membership role';END IF;
 IF expiry<=now() OR expiry>now()+interval '7 days' THEN RAISE EXCEPTION 'Invalid invitation expiry';END IF;
 UPDATE invitations SET state='EXPIRED' WHERE organization_id=org AND state='PENDING' AND expires_at<=now();
 INSERT INTO invitations(organization_id,email,role,token_hash,created_by,expires_at) VALUES(org,lower(target_email),member_role,invitation_hash,eb.user_id(),expiry) RETURNING id INTO invitation;
 PERFORM eb.audit(org,'membership.invited',invitation::text,jsonb_build_object('role',member_role));
 INSERT INTO outbox_events(organization_id,event_type,aggregate_id,payload) VALUES(org,'membership.invited.v1',invitation,jsonb_build_object('invitationId',invitation));
 RETURN invitation;
END $$;
CREATE FUNCTION eb.accept_invitation(invitation_hash text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE invitation invitations; uid uuid:=eb.user_id(); verified_email text; BEGIN
 SELECT * INTO invitation FROM invitations WHERE token_hash=invitation_hash FOR UPDATE;
 IF invitation.id IS NULL OR invitation.state<>'PENDING' OR invitation.expires_at<=now() THEN RAISE EXCEPTION 'Invitation unavailable';END IF;
 SELECT lower(email) INTO verified_email FROM users WHERE id=uid AND NOT disabled;
 IF verified_email IS NULL OR verified_email<>invitation.email THEN RAISE EXCEPTION 'Invitation identity mismatch';END IF;
 IF EXISTS(SELECT 1 FROM memberships WHERE organization_id=invitation.organization_id AND user_id=uid AND revoked_at IS NULL) THEN RAISE EXCEPTION 'Membership already active';END IF;
 INSERT INTO memberships(organization_id,user_id,role) VALUES(invitation.organization_id,uid,invitation.role) ON CONFLICT(organization_id,user_id) DO UPDATE SET revoked_at=NULL,role=excluded.role;
 UPDATE invitations SET state='ACCEPTED',accepted_by=uid,accepted_at=now() WHERE id=invitation.id;
 PERFORM eb.audit(invitation.organization_id,'membership.joined',uid::text,jsonb_build_object('invitationId',invitation.id,'role',invitation.role));RETURN invitation.organization_id;
END $$;
CREATE FUNCTION eb.revoke_invitation(invitation uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE org uuid;BEGIN
 SELECT organization_id INTO org FROM invitations WHERE id=invitation FOR UPDATE;
 IF eb.role(org) NOT IN ('vendor_owner','vendor_admin','customer_owner') OR eb.role(org) IS NULL THEN RAISE EXCEPTION 'Membership management denied';END IF;
 UPDATE invitations SET state='REVOKED' WHERE id=invitation AND state='PENDING';PERFORM eb.audit(org,'invitation.revoked',invitation::text,'{}'::jsonb);
END $$;
CREATE FUNCTION eb.change_member(org uuid,target uuid,new_role text,revoke boolean) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE org_kind text;current_role text;BEGIN
 SELECT kind INTO org_kind FROM organizations WHERE id=org FOR UPDATE;
 IF eb.role(org) NOT IN ('vendor_owner','customer_owner') OR eb.role(org) IS NULL OR target=eb.user_id() THEN RAISE EXCEPTION 'Owner authority and a different target required';END IF;
 SELECT role INTO current_role FROM memberships WHERE organization_id=org AND user_id=target AND revoked_at IS NULL FOR UPDATE;
 IF current_role IS NULL OR current_role IN ('vendor_owner','customer_owner') THEN RAISE EXCEPTION 'Cannot edit ownership through membership';END IF;
 IF NOT revoke AND NOT((org_kind='VENDOR' AND new_role IN ('vendor_admin','vendor_operator')) OR (org_kind='CUSTOMER' AND new_role='customer_member')) THEN RAISE EXCEPTION 'Invalid membership role';END IF;
 UPDATE memberships SET revoked_at=CASE WHEN revoke THEN now() ELSE NULL END,role=CASE WHEN revoke THEN role ELSE new_role END WHERE organization_id=org AND user_id=target;
 PERFORM eb.audit(org,CASE WHEN revoke THEN 'membership.revoked' ELSE 'membership.role_changed' END,target::text,jsonb_build_object('previousRole',current_role,'newRole',CASE WHEN revoke THEN NULL ELSE new_role END));
END $$;
CREATE FUNCTION eb.request_ownership_transfer(org uuid,target uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE transfer uuid;BEGIN
 PERFORM 1 FROM organizations WHERE id=org FOR UPDATE;
 IF eb.role(org) NOT IN ('vendor_owner','customer_owner') OR eb.role(org) IS NULL OR target=eb.user_id() OR NOT EXISTS(SELECT 1 FROM memberships WHERE organization_id=org AND user_id=target AND revoked_at IS NULL AND role NOT IN ('vendor_owner','customer_owner')) THEN RAISE EXCEPTION 'Invalid ownership transfer';END IF;
 UPDATE ownership_transfers SET state='EXPIRED' WHERE organization_id=org AND state='PENDING' AND expires_at<=now();
 INSERT INTO ownership_transfers(organization_id,from_user_id,to_user_id) VALUES(org,eb.user_id(),target) RETURNING id INTO transfer;PERFORM eb.audit(org,'ownership.transfer_requested',transfer::text,jsonb_build_object('toUserId',target));RETURN transfer;
END $$;
CREATE FUNCTION eb.accept_ownership_transfer(transfer uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE change ownership_transfers;org_kind text;BEGIN
 SELECT * INTO change FROM ownership_transfers WHERE id=transfer FOR UPDATE;
 IF change.id IS NULL OR change.to_user_id<>eb.user_id() OR change.state<>'PENDING' OR change.expires_at<=now() THEN RAISE EXCEPTION 'Transfer unavailable';END IF;
 SELECT kind INTO org_kind FROM organizations WHERE id=change.organization_id FOR UPDATE;
 IF NOT eb.member(change.organization_id) OR NOT EXISTS(SELECT 1 FROM memberships WHERE organization_id=change.organization_id AND user_id=change.from_user_id AND revoked_at IS NULL AND role IN ('vendor_owner','customer_owner')) THEN RAISE EXCEPTION 'Transfer authority revoked';END IF;
 UPDATE memberships SET role=CASE WHEN org_kind='VENDOR' THEN 'vendor_admin' ELSE 'customer_member' END WHERE organization_id=change.organization_id AND user_id=change.from_user_id;
 UPDATE memberships SET role=CASE WHEN org_kind='VENDOR' THEN 'vendor_owner' ELSE 'customer_owner' END WHERE organization_id=change.organization_id AND user_id=change.to_user_id;
 UPDATE ownership_transfers SET state='ACCEPTED',accepted_at=now() WHERE id=transfer;PERFORM eb.audit(change.organization_id,'ownership.transferred',transfer::text,jsonb_build_object('fromUserId',change.from_user_id,'toUserId',change.to_user_id));RETURN change.organization_id;
END $$;
CREATE FUNCTION eb.request_account_deletion() RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE request_id uuid;uid uuid:=eb.user_id();membership memberships;BEGIN
 PERFORM 1 FROM users WHERE id=uid AND NOT disabled FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Account unavailable';END IF;
 IF EXISTS(SELECT 1 FROM memberships WHERE user_id=uid AND revoked_at IS NULL AND role IN ('vendor_owner','customer_owner')) THEN RAISE EXCEPTION 'Transfer organization ownership before deletion';END IF;
 FOR membership IN SELECT * FROM memberships WHERE user_id=uid AND revoked_at IS NULL LOOP PERFORM eb.audit(membership.organization_id,'account.deletion_requested',uid::text,'{}'::jsonb);END LOOP;
 INSERT INTO account_deletion_requests(user_id) VALUES(uid) RETURNING id INTO request_id;
 UPDATE memberships SET revoked_at=now() WHERE user_id=uid AND revoked_at IS NULL;UPDATE api_keys SET revoked_at=now() WHERE user_id=uid AND revoked_at IS NULL;UPDATE sessions SET revoked_at=now() WHERE user_id=uid AND revoked_at IS NULL;UPDATE users SET disabled=true WHERE id=uid;
 INSERT INTO security_events(actor_id,action,details) VALUES(uid,'account.access_revoked_for_deletion',jsonb_build_object('requestId',request_id));RETURN request_id;
END $$;
REVOKE ALL ON FUNCTION eb.invite_member(uuid,text,text,text,timestamptz),eb.accept_invitation(text),eb.revoke_invitation(uuid),eb.change_member(uuid,uuid,text,boolean),eb.request_ownership_transfer(uuid,uuid),eb.accept_ownership_transfer(uuid),eb.request_account_deletion() FROM PUBLIC;
GRANT SELECT ON invitations,ownership_transfers,account_deletion_requests,security_events TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.invite_member(uuid,text,text,text,timestamptz),eb.accept_invitation(text),eb.revoke_invitation(uuid),eb.change_member(uuid,uuid,text,boolean),eb.request_ownership_transfer(uuid,uuid),eb.accept_ownership_transfer(uuid),eb.request_account_deletion() TO exitbond_app;
