-- CANDIDATE ONLY. No active migration manifest entry or shared database application.
-- Failure persistence is atomic with one bounded durable event. Recipient fanout is batched.
CREATE TABLE notification_identity_issuers (
 issuer text PRIMARY KEY CHECK(length(issuer) BETWEEN 8 AND 512), enabled boolean NOT NULL DEFAULT false,
 configuration_reference text NOT NULL CHECK(length(configuration_reference)>10)
);
CREATE TABLE notification_email_assertions (
 user_id uuid PRIMARY KEY REFERENCES users(id), email text NOT NULL, subject text NOT NULL,
 issuer text NOT NULL REFERENCES notification_identity_issuers(issuer), idp_sid text NOT NULL,
 observed_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION eb.audit_notification_issuer() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 INSERT INTO security_events(action,details) VALUES('notification.issuer_configuration_changed',jsonb_build_object('operation',TG_OP,'databaseActor',session_user,'before',CASE WHEN TG_OP<>'INSERT' THEN to_jsonb(OLD) ELSE NULL END,'after',CASE WHEN TG_OP<>'DELETE' THEN to_jsonb(NEW) ELSE NULL END));
 IF TG_OP='DELETE' THEN RETURN OLD;END IF;RETURN NEW;
END $$;
CREATE TRIGGER notification_issuer_audit AFTER INSERT OR UPDATE OR DELETE ON notification_identity_issuers FOR EACH ROW EXECUTE FUNCTION eb.audit_notification_issuer();
CREATE FUNCTION eb.record_notification_email_assertion(actor uuid,subject_value text,email_value text,issuer_value text,sid_value text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE u users;
BEGIN
 IF session_user<>'exitbond_app' OR actor IS NULL OR subject_value IS NULL OR email_value IS NULL OR issuer_value IS NULL OR sid_value IS NULL
 OR length(subject_value) NOT BETWEEN 1 AND 1024 OR length(email_value) NOT BETWEEN 3 AND 320 OR length(issuer_value) NOT BETWEEN 8 AND 512 OR length(sid_value) NOT BETWEEN 1 AND 512 THEN RAISE EXCEPTION 'Trusted bounded identity assertion required';END IF;
 SELECT * INTO u FROM users WHERE id=actor FOR UPDATE;
 IF u.id IS NULL OR u.disabled OR u.subject<>subject_value OR u.email<>email_value
 OR left(subject_value,length(issuer_value)+1)<>issuer_value||'|'
 OR NOT EXISTS(SELECT 1 FROM notification_identity_issuers WHERE issuer=issuer_value AND enabled)
 OR NOT EXISTS(SELECT 1 FROM sessions WHERE user_id=actor AND idp_sid=sid_value AND revoked_at IS NULL AND expires_at>now() AND assurance_policy IN('OIDC_ACR2_V1','OIDC_REGISTRATION_V1'))
 THEN RAISE EXCEPTION 'Verified configured identity and current session binding required'; END IF;
 INSERT INTO notification_email_assertions(user_id,email,subject,issuer,idp_sid)
 VALUES(actor,email_value,subject_value,issuer_value,sid_value)
 ON CONFLICT(user_id) DO UPDATE SET email=excluded.email,subject=excluded.subject,issuer=excluded.issuer,idp_sid=excluded.idp_sid,observed_at=now();
 INSERT INTO security_events(actor_id,action,details) VALUES(actor,'notification.email_asserted',jsonb_build_object('issuer',issuer_value));
 RETURN true;
END $$;
CREATE TABLE recovery_notice_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), agreement_id uuid NOT NULL REFERENCES agreements(id),
 job_kind text NOT NULL CHECK(job_kind IN('EXPORT','DRILL')),job_id uuid NOT NULL,
 job_attempt integer NOT NULL CHECK(job_attempt>=0),failure_state text NOT NULL CHECK(failure_state IN('FAILED','BLOCKED')),
 event_type text NOT NULL CHECK(event_type IN('recovery.export_failed','recovery.verification_failed')),
 occurred_at timestamptz NOT NULL DEFAULT now(),fanout_state text NOT NULL DEFAULT 'PENDING' CHECK(fanout_state IN('PENDING','READY')),
 reminder_ordinal integer NOT NULL DEFAULT 0 CHECK(reminder_ordinal BETWEEN 0 AND 2),
 next_reminder_at timestamptz NOT NULL DEFAULT now()+interval '1 day',
 UNIQUE(job_kind,job_id,job_attempt,failure_state)
);
CREATE TABLE recovery_notice_deliveries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),event_id uuid NOT NULL REFERENCES recovery_notice_events(id),
 organization_id uuid NOT NULL REFERENCES organizations(id),user_id uuid NOT NULL REFERENCES users(id),
 ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 2),
 state text NOT NULL CHECK(state IN('QUEUED','LEASED','SENDING','ACCEPTED','RETRY_WAIT','OUTCOME_UNKNOWN','DEAD_LETTER','BLOCKED','SUPPRESSED','CANCELLED')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 lease_token uuid,lease_until timestamptz,available_at timestamptz NOT NULL DEFAULT now(),
 error_code text,provider_message_id text,accepted_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(event_id,user_id,ordinal),
 CHECK((state='ACCEPTED')=(accepted_at IS NOT NULL)),
 CHECK(state NOT IN('LEASED','SENDING') OR (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
 CHECK(state NOT IN('SENDING','ACCEPTED','RETRY_WAIT','OUTCOME_UNKNOWN','DEAD_LETTER') OR attempts>=1)
);
CREATE TABLE recovery_notice_attempts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),delivery_id uuid NOT NULL REFERENCES recovery_notice_deliveries(id),
 attempt integer NOT NULL CHECK(attempt BETWEEN 1 AND 5),outcome text NOT NULL CHECK(outcome IN('ACCEPTED','RETRY_WAIT','DEAD_LETTER','OUTCOME_UNKNOWN')),error_code text CHECK(error_code IS NULL OR error_code~'^[A-Z_]{3,80}$'),
 occurred_at timestamptz NOT NULL DEFAULT now(),UNIQUE(delivery_id,attempt)
);
CREATE FUNCTION eb.guard_notification_attempt() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Notification attempt evidence is append only';END IF;
 IF NOT EXISTS(SELECT 1 FROM recovery_notice_deliveries d WHERE d.id=NEW.delivery_id AND d.attempts=NEW.attempt AND d.state=NEW.outcome AND d.error_code IS NOT DISTINCT FROM NEW.error_code) THEN RAISE EXCEPTION 'Attempt must match committed delivery outcome';END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER notification_attempt_immutable BEFORE INSERT OR UPDATE OR DELETE ON recovery_notice_attempts FOR EACH ROW EXECUTE FUNCTION eb.guard_notification_attempt();
CREATE INDEX recovery_notice_due ON recovery_notice_deliveries(state,available_at);
CREATE INDEX recovery_notice_fanout ON recovery_notice_events(fanout_state,occurred_at);
CREATE FUNCTION eb.notification_owner(org uuid,actor uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=org AND m.user_id=actor AND m.revoked_at IS NULL AND NOT u.disabled AND m.role IN('vendor_owner','customer_owner')) $$;
CREATE FUNCTION eb.notification_email_verified(actor uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM notification_email_assertions v JOIN users u ON u.id=v.user_id JOIN notification_identity_issuers i ON i.issuer=v.issuer WHERE v.user_id=actor AND v.email=u.email AND v.subject=u.subject AND NOT u.disabled AND i.enabled) $$;
-- An individual owning both parties receives one notice. The stored organization is
-- provenance only: current ownership of either agreement party authorizes the notice.
CREATE FUNCTION eb.notification_event_owner(event uuid,actor uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM recovery_notice_events n JOIN agreements a ON a.id=n.agreement_id WHERE n.id=event AND (eb.notification_owner(a.vendor_id,actor) OR eb.notification_owner(a.customer_id,actor))) $$;

ALTER TABLE user_notifications ADD COLUMN recovery_event_id uuid REFERENCES recovery_notice_events(id);
ALTER TABLE user_notifications ADD COLUMN recipient_organization_id uuid REFERENCES organizations(id);
ALTER TABLE user_notifications ADD CONSTRAINT notice_recipient_binding CHECK((recovery_event_id IS NULL)=(recipient_organization_id IS NULL));
DROP POLICY notifications_own ON user_notifications;
CREATE POLICY notifications_own ON user_notifications TO exitbond_app USING(user_id=eb.user_id()
 AND (resource_type='ACCOUNT' OR (resource_type='CASE' AND eb.support_access(resource_id)) OR (resource_type='AGREEMENT' AND eb.agreement_access(resource_id)))
 AND (recovery_event_id IS NULL OR eb.notification_event_owner(recovery_event_id,eb.user_id())));

CREATE FUNCTION eb.capture_recovery_notice() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE agreement_value uuid;kind_value text;
BEGIN
 IF NEW.state NOT IN('FAILED','BLOCKED') THEN RETURN NEW;END IF;
 IF TG_OP='UPDATE' AND OLD.state=NEW.state AND OLD.attempts=NEW.attempts THEN RETURN NEW;END IF;
 IF TG_TABLE_NAME='recovery_jobs' THEN agreement_value:=NEW.agreement_id;kind_value:='EXPORT';
 ELSE SELECT agreement_id INTO agreement_value FROM snapshots WHERE id=NEW.snapshot_id;kind_value:='DRILL';END IF;
 INSERT INTO recovery_notice_events(agreement_id,job_kind,job_id,job_attempt,failure_state,event_type)
 VALUES(agreement_value,kind_value,NEW.id,NEW.attempts,NEW.state,CASE WHEN kind_value='EXPORT' THEN 'recovery.export_failed' ELSE 'recovery.verification_failed' END)
 ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER recovery_notice_capture AFTER INSERT OR UPDATE OF state,attempts ON recovery_jobs FOR EACH ROW EXECUTE FUNCTION eb.capture_recovery_notice();
CREATE TRIGGER drill_notice_capture AFTER INSERT OR UPDATE OF state,attempts ON recovery_drill_jobs FOR EACH ROW EXECUTE FUNCTION eb.capture_recovery_notice();

CREATE FUNCTION eb.materialize_recovery_notices() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE e recovery_notice_events;r record;made integer:=0;email_state text;code text;
BEGIN
 SELECT * INTO e FROM recovery_notice_events WHERE fanout_state='PENDING' ORDER BY occurred_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
 IF e.id IS NULL THEN RETURN 0;END IF;
 FOR r IN SELECT DISTINCT ON(m.user_id) m.organization_id,m.user_id,coalesce(p.optional_email,false) AS optional_email,coalesce(p.recovery_reminders,true) AS recovery_reminders
 FROM agreements a JOIN memberships m ON m.organization_id IN(a.vendor_id,a.customer_id) JOIN users u ON u.id=m.user_id LEFT JOIN notification_preferences p ON p.user_id=m.user_id
 WHERE a.id=e.agreement_id AND m.revoked_at IS NULL AND NOT u.disabled AND m.role IN('vendor_owner','customer_owner')
 AND NOT EXISTS(SELECT 1 FROM recovery_notice_deliveries d WHERE d.event_id=e.id AND d.user_id=m.user_id AND d.ordinal=e.reminder_ordinal)
 ORDER BY m.user_id,m.organization_id LIMIT 25 LOOP
  email_state:='QUEUED';code:=NULL;
  IF e.reminder_ordinal>0 AND (NOT r.optional_email OR NOT r.recovery_reminders) THEN email_state:='SUPPRESSED';code:='OPTIONAL_PREFERENCE';
  ELSIF NOT eb.notification_email_verified(r.user_id) THEN email_state:='BLOCKED';code:='EMAIL_VERIFICATION_REQUIRED';END IF;
  INSERT INTO recovery_notice_deliveries(event_id,organization_id,user_id,ordinal,state,error_code) VALUES(e.id,r.organization_id,r.user_id,e.reminder_ordinal,email_state,code) ON CONFLICT DO NOTHING;
  IF e.reminder_ordinal=0 OR r.recovery_reminders THEN
   INSERT INTO user_notifications(user_id,category,resource_type,resource_id,message_key,recovery_event_id,recipient_organization_id)
   VALUES(r.user_id,'RECOVERY','AGREEMENT',e.agreement_id,e.event_type||':'||e.id::text||':'||e.reminder_ordinal::text,e.id,r.organization_id) ON CONFLICT DO NOTHING;
  END IF;
  made:=made+1;
 END LOOP;
 IF made<25 THEN UPDATE recovery_notice_events SET fanout_state='READY' WHERE id=e.id;END IF;
 RETURN made;
END $$;

CREATE FUNCTION eb.schedule_recovery_notice_reminders() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE e recovery_notice_events;count_events integer:=0;
BEGIN
 FOR e IN SELECT n.* FROM recovery_notice_events n JOIN agreements a ON a.id=n.agreement_id
 WHERE n.fanout_state='READY' AND n.reminder_ordinal<2 AND n.next_reminder_at<=now() AND a.recovery_status<>'HEALTHY'
 AND ((n.job_kind='EXPORT' AND EXISTS(SELECT 1 FROM recovery_jobs j WHERE j.id=n.job_id AND j.state IN('FAILED','BLOCKED')))
 OR (n.job_kind='DRILL' AND EXISTS(SELECT 1 FROM recovery_drill_jobs j WHERE j.id=n.job_id AND j.state IN('FAILED','BLOCKED'))))
 ORDER BY n.next_reminder_at FOR UPDATE OF n SKIP LOCKED LIMIT 25 LOOP
  UPDATE recovery_notice_events SET reminder_ordinal=reminder_ordinal+1,next_reminder_at=now()+interval '2 days',fanout_state='PENDING' WHERE id=e.id;
  count_events:=count_events+1;
 END LOOP;
 RETURN count_events;
END $$;

CREATE FUNCTION eb.claim_recovery_notice() RETURNS TABLE(id uuid,lease_token uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE selected recovery_notice_deliveries;
BEGIN
 -- Only a committed send phase is uncertain. Never auto-retry an expired SENDING delivery.
 WITH expired AS(UPDATE recovery_notice_deliveries SET state='OUTCOME_UNKNOWN',error_code='SEND_LEASE_EXPIRED',lease_until=NULL WHERE recovery_notice_deliveries.id IN(SELECT d.id FROM recovery_notice_deliveries d WHERE d.state='SENDING' AND d.lease_until<=now() ORDER BY d.lease_until FOR UPDATE SKIP LOCKED LIMIT 25) RETURNING recovery_notice_deliveries.id,attempts,state,error_code)
 INSERT INTO recovery_notice_attempts(delivery_id,attempt,outcome,error_code) SELECT expired.id,attempts,state,error_code FROM expired;
 UPDATE recovery_notice_deliveries SET state='QUEUED',lease_token=NULL,lease_until=NULL WHERE recovery_notice_deliveries.id IN(SELECT d.id FROM recovery_notice_deliveries d WHERE d.state='LEASED' AND d.lease_until<=now() ORDER BY d.lease_until FOR UPDATE SKIP LOCKED LIMIT 25);
 -- Fresh verified sign-in can unblock only this precise prerequisite. Never requeue
 -- ACCEPTED/OUTCOME_UNKNOWN; those need provider evidence and explicit reconciliation.
 UPDATE recovery_notice_deliveries SET state='QUEUED',error_code=NULL,available_at=now(),lease_token=NULL,lease_until=NULL WHERE recovery_notice_deliveries.id IN(SELECT d.id FROM recovery_notice_deliveries d WHERE d.state='BLOCKED' AND d.error_code='EMAIL_VERIFICATION_REQUIRED' AND eb.notification_event_owner(d.event_id,d.user_id) AND eb.notification_email_verified(d.user_id) ORDER BY d.created_at,d.id FOR UPDATE SKIP LOCKED LIMIT 25);
 SELECT * INTO selected FROM recovery_notice_deliveries d WHERE d.state IN('QUEUED','RETRY_WAIT') AND d.available_at<=now() ORDER BY d.available_at,d.id FOR UPDATE SKIP LOCKED LIMIT 1;
 IF selected.id IS NULL THEN RETURN;END IF;
 IF NOT eb.notification_event_owner(selected.event_id,selected.user_id) THEN UPDATE recovery_notice_deliveries SET state='CANCELLED',error_code='AUTHORITY_REVOKED' WHERE recovery_notice_deliveries.id=selected.id;RETURN;END IF;
 IF NOT eb.notification_email_verified(selected.user_id) THEN UPDATE recovery_notice_deliveries SET state='BLOCKED',error_code='EMAIL_VERIFICATION_REQUIRED' WHERE recovery_notice_deliveries.id=selected.id;RETURN;END IF;
 UPDATE recovery_notice_deliveries SET state='LEASED',lease_token=gen_random_uuid(),lease_until=now()+interval '1 minute' WHERE recovery_notice_deliveries.id=selected.id RETURNING * INTO selected;
 RETURN QUERY SELECT selected.id,selected.lease_token;
END $$;

CREATE FUNCTION eb.begin_recovery_notice_send(target uuid,token uuid) RETURNS TABLE(email text,agreement_id uuid,event_type text,occurred_at timestamptz,ordinal integer,attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d recovery_notice_deliveries;
BEGIN
 SELECT * INTO d FROM recovery_notice_deliveries WHERE id=target FOR UPDATE;
 IF d.id IS NULL OR d.state<>'LEASED' OR d.lease_token IS DISTINCT FROM token OR d.lease_until<=now() THEN RETURN;END IF;
 IF NOT eb.notification_event_owner(d.event_id,d.user_id) THEN UPDATE recovery_notice_deliveries SET state='CANCELLED',error_code='AUTHORITY_REVOKED',lease_until=NULL WHERE id=d.id;RETURN;END IF;
 IF NOT eb.notification_email_verified(d.user_id) THEN UPDATE recovery_notice_deliveries SET state='BLOCKED',error_code='EMAIL_VERIFICATION_REQUIRED',lease_until=NULL WHERE id=d.id;RETURN;END IF;
 IF d.ordinal>0 AND NOT EXISTS(SELECT 1 FROM notification_preferences p WHERE p.user_id=d.user_id AND p.optional_email AND p.recovery_reminders) THEN UPDATE recovery_notice_deliveries SET state='SUPPRESSED',error_code='OPTIONAL_PREFERENCE',lease_until=NULL WHERE id=d.id;RETURN;END IF;
 UPDATE recovery_notice_deliveries SET state='SENDING',attempts=attempts+1,lease_until=now()+interval '1 minute' WHERE id=d.id;
 RETURN QUERY SELECT u.email,n.agreement_id,n.event_type,n.occurred_at,d.ordinal,d.attempts+1 FROM users u JOIN recovery_notice_events n ON n.id=d.event_id WHERE u.id=d.user_id;
END $$;

CREATE FUNCTION eb.finish_recovery_notice(target uuid,token uuid,outcome_value text,code_value text,message_value text,delay_ms integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d recovery_notice_deliveries;
BEGIN
 IF outcome_value IS NULL OR outcome_value NOT IN('ACCEPTED','RETRY_WAIT','DEAD_LETTER','OUTCOME_UNKNOWN') OR delay_ms IS NULL OR delay_ms NOT BETWEEN 0 AND 3600000 OR (code_value IS NOT NULL AND code_value!~'^[A-Z_]{3,80}$') OR (message_value IS NOT NULL AND length(message_value)>200) OR (outcome_value='ACCEPTED' AND (message_value IS NULL OR code_value IS NOT NULL)) THEN RAISE EXCEPTION 'Invalid delivery result';END IF;
 SELECT * INTO d FROM recovery_notice_deliveries WHERE id=target FOR UPDATE;
 IF d.id IS NULL OR d.state<>'SENDING' OR d.lease_token IS DISTINCT FROM token THEN RETURN false;END IF;
 IF outcome_value='RETRY_WAIT' AND d.attempts>=5 THEN outcome_value:='DEAD_LETTER';END IF;
 UPDATE recovery_notice_deliveries SET state=outcome_value,error_code=code_value,provider_message_id=message_value,accepted_at=CASE WHEN outcome_value='ACCEPTED' THEN now() ELSE NULL END,lease_until=NULL,available_at=now()+delay_ms*interval '1 millisecond' WHERE id=d.id;
 INSERT INTO recovery_notice_attempts(delivery_id,attempt,outcome,error_code) VALUES(d.id,d.attempts,outcome_value,code_value);
 INSERT INTO security_events(action,details) VALUES('notification.send_outcome',jsonb_build_object('deliveryId',d.id,'outcome',outcome_value,'attempt',d.attempts));
 RETURN true;
END $$;

ALTER TABLE notification_identity_issuers ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_email_assertions ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery_notice_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery_notice_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery_notice_attempts ENABLE ROW LEVEL SECURITY;
CREATE POLICY notice_events_party ON recovery_notice_events FOR SELECT TO exitbond_app USING(eb.agreement_access(agreement_id));
CREATE POLICY notice_deliveries_owner ON recovery_notice_deliveries FOR SELECT TO exitbond_app USING(user_id=eb.user_id() AND eb.notification_event_owner(event_id,eb.user_id()));
CREATE POLICY notice_attempts_owner ON recovery_notice_attempts FOR SELECT TO exitbond_app USING(EXISTS(SELECT 1 FROM recovery_notice_deliveries d WHERE d.id=delivery_id AND d.user_id=eb.user_id() AND eb.notification_event_owner(d.event_id,eb.user_id())));
GRANT SELECT ON recovery_notice_events,recovery_notice_deliveries,recovery_notice_attempts TO exitbond_app;
REVOKE ALL ON FUNCTION eb.record_notification_email_assertion(uuid,text,text,text,text),eb.notification_owner(uuid,uuid),eb.notification_event_owner(uuid,uuid),eb.notification_email_verified(uuid),eb.audit_notification_issuer(),eb.guard_notification_attempt(),eb.capture_recovery_notice(),eb.materialize_recovery_notices(),eb.schedule_recovery_notice_reminders(),eb.claim_recovery_notice(),eb.begin_recovery_notice_send(uuid,uuid),eb.finish_recovery_notice(uuid,uuid,text,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.record_notification_email_assertion(uuid,text,text,text,text),eb.notification_owner(uuid,uuid),eb.notification_event_owner(uuid,uuid) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.materialize_recovery_notices(),eb.schedule_recovery_notice_reminders(),eb.claim_recovery_notice(),eb.begin_recovery_notice_send(uuid,uuid),eb.finish_recovery_notice(uuid,uuid,text,text,text,integer) TO exitbond_worker;
