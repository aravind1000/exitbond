-- INACTIVE forward candidate after 037. Never edit already-applied 037 or auto-apply this file.
-- Application/worker database identities are trusted code boundaries, not SNS cryptographic verifiers.
CREATE TABLE notification_ses_profiles (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),region text NOT NULL CHECK(region~'^[a-z]{2}-[a-z]+-[0-9]$'),account_id text NOT NULL CHECK(account_id~'^[0-9]{12}$'),
 topic_arn text NOT NULL UNIQUE,source_arn text NOT NULL,sender_address text NOT NULL,configuration_set text NOT NULL CHECK(configuration_set~'^[A-Za-z0-9_-]{1,64}$'),
 secret_reference text NOT NULL,approval_reference text NOT NULL CHECK(length(approval_reference) BETWEEN 12 AND 512),verified_sender_reference text NOT NULL CHECK(length(verified_sender_reference) BETWEEN 12 AND 512),
 smtp_port integer NOT NULL CHECK(smtp_port IN(465,587)),enabled boolean NOT NULL DEFAULT false,
 CHECK(topic_arn LIKE 'arn:aws:sns:'||region||':'||account_id||':%'),
 CHECK(source_arn LIKE 'arn:aws:ses:'||region||':'||account_id||':identity/%'),
 CHECK(secret_reference LIKE 'arn:aws:secretsmanager:'||region||':'||account_id||':secret:exitbond/notifications/%')
);
CREATE FUNCTION eb.audit_ses_profile() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 INSERT INTO security_events(action,details) VALUES('notification.ses_profile_changed',jsonb_build_object('operation',TG_OP,'databaseActor',session_user,'profileId',coalesce(NEW.id,OLD.id),'enabled',NEW.enabled));
 IF TG_OP='DELETE' THEN RETURN OLD;END IF;RETURN NEW;
END $$;
CREATE TRIGGER ses_profile_audit AFTER INSERT OR UPDATE OR DELETE ON notification_ses_profiles FOR EACH ROW EXECUTE FUNCTION eb.audit_ses_profile();
CREATE TABLE notification_ses_sends (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),delivery_id uuid NOT NULL REFERENCES recovery_notice_deliveries(id),profile_id uuid NOT NULL REFERENCES notification_ses_profiles(id),
 attempt integer NOT NULL CHECK(attempt BETWEEN 1 AND 5),user_id uuid NOT NULL REFERENCES users(id),recipient_digest text NOT NULL CHECK(recipient_digest~'^[a-f0-9]{64}$'),
 send_lease_token uuid NOT NULL,provider_message_id text CHECK(provider_message_id IS NULL OR provider_message_id~'^[A-Za-z0-9_-]{1,200}$'),
 started_at timestamptz NOT NULL DEFAULT now(),smtp_completed_at timestamptz,smtp_outcome text CHECK(smtp_outcome IN('ACCEPTED','RETRY_WAIT','DEAD_LETTER','OUTCOME_UNKNOWN')),
 UNIQUE(delivery_id,attempt),UNIQUE(profile_id,provider_message_id)
);
CREATE TABLE notification_ses_receipts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),profile_id uuid NOT NULL REFERENCES notification_ses_profiles(id),topic_arn text NOT NULL,sns_message_id uuid NOT NULL,
 body_digest text NOT NULL CHECK(body_digest~'^[a-f0-9]{64}$'),content_digest text NOT NULL CHECK(content_digest~'^[a-f0-9]{64}$'),certificate_digest text NOT NULL CHECK(certificate_digest~'^[a-f0-9]{64}$'),signed_at timestamptz NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),
 correlation_id uuid NOT NULL,provider_message_id text NOT NULL CHECK(provider_message_id~'^[A-Za-z0-9_-]{1,200}$'),recipient_digest text NOT NULL CHECK(recipient_digest~'^[a-f0-9]{64}$'),
 kind text NOT NULL CHECK(kind IN('SEND','DELIVERY','HARD_BOUNCE','TRANSIENT_BOUNCE','UNDETERMINED_BOUNCE','COMPLAINT')),occurred_at timestamptz NOT NULL,
 UNIQUE(topic_arn,sns_message_id)
);
CREATE TABLE notification_ses_receipt_work (
 receipt_id uuid PRIMARY KEY REFERENCES notification_ses_receipts(id),state text NOT NULL DEFAULT 'PENDING' CHECK(state IN('PENDING','APPLIED','UNMATCHED','CONFLICT','STALE_RECIPIENT')),
 processed_at timestamptz,reason text
);
CREATE TABLE notification_ses_feedback (
 send_id uuid PRIMARY KEY REFERENCES notification_ses_sends(id),provider_acceptance_observed_at timestamptz NOT NULL,
 mail_server_delivery_at timestamptz,hard_bounce_at timestamptz,transient_bounce_at timestamptz,undetermined_bounce_at timestamptz,complaint_at timestamptz,
 last_receipt_id uuid NOT NULL REFERENCES notification_ses_receipts(id)
);
CREATE TABLE notification_email_suppressions (
 user_id uuid NOT NULL REFERENCES users(id),recipient_digest text NOT NULL CHECK(recipient_digest~'^[a-f0-9]{64}$'),
 reason text NOT NULL CHECK(reason IN('HARD_BOUNCE','COMPLAINT')),receipt_id uuid NOT NULL REFERENCES notification_ses_receipts(id),created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id,recipient_digest,reason)
);
CREATE FUNCTION eb.immutable_ses_receipt() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN RAISE EXCEPTION 'Provider receipt and suppression history is append only';END $$;
CREATE TRIGGER ses_receipt_immutable BEFORE UPDATE OR DELETE ON notification_ses_receipts FOR EACH ROW EXECUTE FUNCTION eb.immutable_ses_receipt();
CREATE TRIGGER email_suppression_immutable BEFORE UPDATE OR DELETE ON notification_email_suppressions FOR EACH ROW EXECUTE FUNCTION eb.immutable_ses_receipt();
CREATE INDEX ses_receipt_pending ON notification_ses_receipt_work(state,receipt_id);

CREATE FUNCTION eb.ses_feedback_profile(target uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object('id',id,'region',region,'accountId',account_id,'topicArn',topic_arn,'sourceArn',source_arn,'from',sender_address,'configurationSet',configuration_set,'secretReference',secret_reference,'approvalReference',approval_reference,'verifiedSenderReference',verified_sender_reference,'port',smtp_port)
 FROM notification_ses_profiles WHERE id=target AND enabled
$$;

-- The receipt is persisted before HTTP acknowledgement. No raw email, headers, DSN diagnostics,
-- document content, confirmation token or unsubscribe URL is stored in this minimized inbox.
CREATE FUNCTION eb.accept_ses_feedback(profile_value uuid,payload jsonb) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE p notification_ses_profiles;existing notification_ses_receipts;created uuid;
BEGIN
 IF session_user<>'exitbond_app' THEN RAISE EXCEPTION 'Trusted feedback receiver required';END IF;
 SELECT * INTO p FROM notification_ses_profiles WHERE id=profile_value AND enabled FOR SHARE;
 IF p.id IS NULL OR payload->>'topicArn' IS DISTINCT FROM p.topic_arn OR payload->>'profileId' IS DISTINCT FROM p.id::text
 OR (payload->>'signedAt')::timestamptz>now()+interval '5 minutes' OR (payload->>'signedAt')::timestamptz<now()-interval '28 days'
 OR (payload->>'occurredAt')::timestamptz>(payload->>'signedAt')::timestamptz+interval '5 minutes' THEN RAISE EXCEPTION 'Invalid provider binding';END IF;
 INSERT INTO notification_ses_receipts(profile_id,topic_arn,sns_message_id,body_digest,content_digest,certificate_digest,signed_at,correlation_id,provider_message_id,recipient_digest,kind,occurred_at)
 VALUES(p.id,p.topic_arn,(payload->>'snsMessageId')::uuid,payload->>'bodyDigest',payload->>'contentDigest',payload->>'certificateDigest',(payload->>'signedAt')::timestamptz,(payload->>'sendId')::uuid,payload->>'providerMessageId',payload->>'recipientDigest',payload->>'kind',(payload->>'occurredAt')::timestamptz)
 ON CONFLICT(topic_arn,sns_message_id) DO NOTHING RETURNING id INTO created;
 IF created IS NULL THEN
  SELECT * INTO existing FROM notification_ses_receipts WHERE topic_arn=p.topic_arn AND sns_message_id=(payload->>'snsMessageId')::uuid;
  IF existing.content_digest IS DISTINCT FROM payload->>'contentDigest' THEN
   INSERT INTO security_events(action,details) VALUES('notification.provider_payload_conflict',jsonb_build_object('receiptId',existing.id,'profileId',p.id));RETURN 'CONFLICT';
  END IF;
  RETURN 'DUPLICATE';
 END IF;
 INSERT INTO notification_ses_receipt_work(receipt_id) VALUES(created);
 INSERT INTO security_events(action,details) VALUES('notification.provider_receipt_accepted',jsonb_build_object('receiptId',created,'profileId',p.id,'kind',payload->>'kind'));
 RETURN 'ACCEPTED';
END $$;

CREATE FUNCTION eb.begin_ses_notice_send(target uuid,token uuid,profile_value uuid)
RETURNS TABLE(send_id uuid,email text,agreement_id uuid,event_type text,occurred_at timestamptz,ordinal integer,attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d recovery_notice_deliveries;u users;mail record;s uuid;blocked text;
BEGIN
 IF session_user<>'exitbond_worker' OR NOT EXISTS(SELECT 1 FROM notification_ses_profiles WHERE id=profile_value AND enabled) THEN RAISE EXCEPTION 'Configured SES worker required';END IF;
 SELECT * INTO d FROM recovery_notice_deliveries WHERE id=target FOR UPDATE;
 IF d.id IS NULL OR d.state<>'LEASED' OR d.lease_token IS DISTINCT FROM token OR d.lease_until<=now() THEN RETURN;END IF;
 SELECT * INTO u FROM users WHERE id=d.user_id FOR SHARE;
 SELECT reason INTO blocked FROM notification_email_suppressions WHERE user_id=u.id AND recipient_digest=encode(digest(u.email,'sha256'),'hex') ORDER BY reason LIMIT 1;
 IF blocked IS NOT NULL THEN
  UPDATE recovery_notice_deliveries SET state='BLOCKED',error_code=CASE WHEN blocked='COMPLAINT' THEN 'EMAIL_COMPLAINT_BLOCKED' ELSE 'EMAIL_HARD_BOUNCED' END,lease_until=NULL WHERE id=d.id;
  INSERT INTO security_events(action,details) VALUES('notification.required_email_blocked',jsonb_build_object('deliveryId',d.id,'reason',blocked));RETURN;
 END IF;
 SELECT * INTO mail FROM eb.begin_recovery_notice_send(target,token);
 IF mail.email IS NULL THEN RETURN;END IF;
 INSERT INTO notification_ses_sends(delivery_id,profile_id,attempt,user_id,recipient_digest,send_lease_token)
 VALUES(d.id,profile_value,mail.attempt,d.user_id,encode(digest(mail.email,'sha256'),'hex'),token) RETURNING id INTO s;
 RETURN QUERY SELECT s,mail.email,mail.agreement_id,mail.event_type,mail.occurred_at,mail.ordinal,mail.attempt;
END $$;

CREATE FUNCTION eb.finish_ses_notice_send(send_value uuid,token uuid,outcome_value text,code_value text,provider_id text,delay_ms integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE s notification_ses_sends;done boolean;
BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'SES worker required';END IF;
 SELECT * INTO s FROM notification_ses_sends WHERE id=send_value FOR UPDATE;
 IF s.id IS NULL OR s.send_lease_token IS DISTINCT FROM token OR s.smtp_completed_at IS NOT NULL THEN RETURN false;END IF;
 IF provider_id IS NOT NULL AND provider_id!~'^[A-Za-z0-9_-]{1,200}$' THEN RAISE EXCEPTION 'Invalid SES message ID';END IF;
 IF provider_id IS NOT NULL AND outcome_value<>'ACCEPTED' THEN RAISE EXCEPTION 'Only accepted SMTP has a provider ID';END IF;
 IF s.provider_message_id IS NOT NULL AND provider_id IS NOT NULL AND s.provider_message_id<>provider_id THEN RAISE EXCEPTION 'Provider identity conflict';END IF;
 -- Original attempt evidence is not rewritten if a lease expiry was already recorded.
 SELECT eb.finish_recovery_notice(s.delivery_id,token,outcome_value,code_value,CASE WHEN outcome_value='ACCEPTED' THEN coalesce(provider_id,'SES_ACCEPTED_ID_UNOBSERVED') ELSE NULL END,delay_ms) INTO done;
 UPDATE notification_ses_sends SET smtp_completed_at=now(),smtp_outcome=outcome_value,provider_message_id=coalesce(provider_message_id,provider_id) WHERE id=s.id;
 INSERT INTO security_events(action,details) VALUES('notification.ses_smtp_outcome',jsonb_build_object('sendId',s.id,'outcome',outcome_value,'originalAttemptCompleted',done));
 RETURN done;
END $$;

CREATE FUNCTION eb.process_ses_feedback() RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE r notification_ses_receipts;s notification_ses_sends;d recovery_notice_deliveries;u users;failure text;
BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'SES worker required';END IF;
 SELECT n.* INTO r FROM notification_ses_receipts n JOIN notification_ses_receipt_work w ON w.receipt_id=n.id WHERE w.state='PENDING' ORDER BY n.received_at,n.id FOR UPDATE OF w SKIP LOCKED LIMIT 1;
 IF r.id IS NULL THEN RETURN 'IDLE';END IF;
 SELECT * INTO s FROM notification_ses_sends WHERE id=r.correlation_id FOR UPDATE;
 IF s.id IS NULL THEN failure:='UNMATCHED';
 ELSIF s.profile_id<>r.profile_id OR s.recipient_digest<>r.recipient_digest OR r.occurred_at<s.started_at-interval '5 minutes'
 OR (s.provider_message_id IS NOT NULL AND s.provider_message_id<>r.provider_message_id) THEN failure:='CONFLICT';
 ELSE
  SELECT * INTO d FROM recovery_notice_deliveries WHERE id=s.delivery_id FOR SHARE;
  SELECT * INTO u FROM users WHERE id=s.user_id FOR SHARE;
  IF u.disabled OR encode(digest(u.email,'sha256'),'hex')<>s.recipient_digest OR NOT eb.notification_event_owner(d.event_id,u.id) THEN failure:='STALE_RECIPIENT';END IF;
 END IF;
 IF failure IS NOT NULL THEN
  -- A changed/revoked identity must not acquire a current delivery status. A validated
  -- complaint about its historical exact address still prevents future reuse of that address.
  IF failure='STALE_RECIPIENT' AND r.kind IN('HARD_BOUNCE','COMPLAINT') THEN
   INSERT INTO notification_email_suppressions(user_id,recipient_digest,reason,receipt_id) VALUES(s.user_id,s.recipient_digest,r.kind,r.id) ON CONFLICT DO NOTHING;
  END IF;
  UPDATE notification_ses_receipt_work SET state=failure,reason=failure,processed_at=now() WHERE receipt_id=r.id;
  INSERT INTO security_events(action,details) VALUES('notification.provider_receipt_quarantined',jsonb_build_object('receiptId',r.id,'reason',failure));RETURN failure;
 END IF;
 -- Immutable provider evidence supplies acceptance independently of uncertain SMTP acknowledgements.
 -- It never requeues a notice or changes the original send-attempt outcome.
 BEGIN
  UPDATE notification_ses_sends SET provider_message_id=coalesce(provider_message_id,r.provider_message_id) WHERE id=s.id;
 EXCEPTION WHEN unique_violation THEN
  UPDATE notification_ses_receipt_work SET state='CONFLICT',reason='PROVIDER_ID_ALREADY_BOUND',processed_at=now() WHERE receipt_id=r.id;
  INSERT INTO security_events(action,details) VALUES('notification.provider_receipt_quarantined',jsonb_build_object('receiptId',r.id,'reason','PROVIDER_ID_ALREADY_BOUND'));RETURN 'CONFLICT';
 END;
 INSERT INTO notification_ses_feedback(send_id,provider_acceptance_observed_at,last_receipt_id) VALUES(s.id,r.received_at,r.id)
 ON CONFLICT(send_id) DO UPDATE SET provider_acceptance_observed_at=least(notification_ses_feedback.provider_acceptance_observed_at,excluded.provider_acceptance_observed_at),last_receipt_id=excluded.last_receipt_id;
 UPDATE notification_ses_feedback SET
 mail_server_delivery_at=CASE WHEN r.kind='DELIVERY' THEN greatest(mail_server_delivery_at,r.occurred_at) ELSE mail_server_delivery_at END,
 hard_bounce_at=CASE WHEN r.kind='HARD_BOUNCE' THEN greatest(hard_bounce_at,r.occurred_at) ELSE hard_bounce_at END,
 transient_bounce_at=CASE WHEN r.kind='TRANSIENT_BOUNCE' THEN greatest(transient_bounce_at,r.occurred_at) ELSE transient_bounce_at END,
 undetermined_bounce_at=CASE WHEN r.kind='UNDETERMINED_BOUNCE' THEN greatest(undetermined_bounce_at,r.occurred_at) ELSE undetermined_bounce_at END,
 complaint_at=CASE WHEN r.kind='COMPLAINT' THEN greatest(complaint_at,r.occurred_at) ELSE complaint_at END WHERE send_id=s.id;
 IF r.kind IN('HARD_BOUNCE','COMPLAINT') THEN
  INSERT INTO notification_email_suppressions(user_id,recipient_digest,reason,receipt_id) VALUES(s.user_id,s.recipient_digest,r.kind,r.id) ON CONFLICT DO NOTHING;
 END IF;
 IF r.kind NOT IN('SEND','DELIVERY') THEN
  INSERT INTO user_notifications(user_id,category,resource_type,resource_id,message_key,recovery_event_id,recipient_organization_id)
  SELECT d.user_id,'RECOVERY','AGREEMENT',e.agreement_id,'recovery.email_feedback:'||s.id::text||':'||r.kind,e.id,d.organization_id FROM recovery_notice_events e WHERE e.id=d.event_id ON CONFLICT DO NOTHING;
 END IF;
 UPDATE notification_ses_receipt_work SET state='APPLIED',processed_at=now() WHERE receipt_id=r.id;
 INSERT INTO security_events(action,details) VALUES('notification.provider_feedback_applied',jsonb_build_object('receiptId',r.id,'sendId',s.id,'kind',r.kind));
 RETURN 'APPLIED';
END $$;

ALTER TABLE notification_ses_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_ses_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_ses_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_ses_receipt_work ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_ses_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_email_suppressions ENABLE ROW LEVEL SECURITY;
CREATE POLICY ses_sends_owner ON notification_ses_sends FOR SELECT TO exitbond_app USING(user_id=eb.user_id() AND EXISTS(SELECT 1 FROM recovery_notice_deliveries d WHERE d.id=delivery_id AND eb.notification_event_owner(d.event_id,eb.user_id())));
CREATE POLICY ses_feedback_owner ON notification_ses_feedback FOR SELECT TO exitbond_app USING(EXISTS(SELECT 1 FROM notification_ses_sends s WHERE s.id=send_id AND s.user_id=eb.user_id()));
-- No application reads of raw receipts, address hashes, leases, profile references or suppression inventory.
GRANT SELECT(id,delivery_id,user_id,attempt,started_at,smtp_completed_at,smtp_outcome) ON notification_ses_sends TO exitbond_app;
GRANT SELECT(send_id,provider_acceptance_observed_at,mail_server_delivery_at,hard_bounce_at,transient_bounce_at,undetermined_bounce_at,complaint_at) ON notification_ses_feedback TO exitbond_app;
REVOKE ALL ON FUNCTION eb.audit_ses_profile(),eb.immutable_ses_receipt(),eb.ses_feedback_profile(uuid),eb.accept_ses_feedback(uuid,jsonb),eb.begin_ses_notice_send(uuid,uuid,uuid),eb.finish_ses_notice_send(uuid,uuid,text,text,text,integer),eb.process_ses_feedback() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.ses_feedback_profile(uuid) TO exitbond_app,exitbond_worker;
GRANT EXECUTE ON FUNCTION eb.accept_ses_feedback(uuid,jsonb) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.begin_ses_notice_send(uuid,uuid,uuid),eb.finish_ses_notice_send(uuid,uuid,text,text,text,integer),eb.process_ses_feedback() TO exitbond_worker;
-- Old send functions cannot bypass the new per-address suppression path on a038 database.
REVOKE EXECUTE ON FUNCTION eb.begin_recovery_notice_send(uuid,uuid),eb.finish_recovery_notice(uuid,uuid,text,text,text,integer) FROM exitbond_worker;
