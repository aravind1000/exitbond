-- INACTIVE forward039. Immutable037/038 remain unchanged; runtime activation is separate.
-- Reuse persisted delivery and provider correlation identities across the expansion.
ALTER TABLE recovery_notice_events ALTER COLUMN agreement_id DROP NOT NULL;
ALTER TABLE recovery_notice_events ALTER COLUMN job_kind DROP NOT NULL;
ALTER TABLE recovery_notice_events ALTER COLUMN job_id DROP NOT NULL;
ALTER TABLE recovery_notice_events ALTER COLUMN job_attempt DROP NOT NULL;
ALTER TABLE recovery_notice_events ALTER COLUMN failure_state DROP NOT NULL;
ALTER TABLE recovery_notice_events DROP CONSTRAINT recovery_notice_events_event_type_check;
ALTER TABLE recovery_notice_events ADD COLUMN resource_type text NOT NULL DEFAULT 'AGREEMENT';
ALTER TABLE recovery_notice_events ADD COLUMN resource_id uuid;
ALTER TABLE recovery_notice_events ADD COLUMN organization_id uuid REFERENCES organizations(id);
ALTER TABLE recovery_notice_events ADD COLUMN target_user_id uuid REFERENCES users(id);
ALTER TABLE recovery_notice_events ADD COLUMN origin_key text UNIQUE CHECK(length(origin_key) BETWEEN 1 AND 250);
ALTER TABLE recovery_notice_events ADD COLUMN deadline_at timestamptz;
UPDATE recovery_notice_events SET resource_id=agreement_id;
ALTER TABLE recovery_notice_events ALTER COLUMN resource_id SET NOT NULL;
ALTER TABLE recovery_notice_events ADD CONSTRAINT general_event_shape CHECK(coalesce(
 (event_type IN('recovery.export_failed','recovery.verification_failed') AND job_kind IS NOT NULL AND job_id IS NOT NULL AND job_attempt IS NOT NULL AND failure_state IS NOT NULL AND agreement_id IS NOT NULL AND resource_type='AGREEMENT' AND resource_id=agreement_id)
 OR (job_kind IS NULL AND job_id IS NULL AND job_attempt IS NULL AND failure_state IS NULL AND origin_key IS NOT NULL AND (
  (event_type IN('security.session_revoked','security.credentials_changed','security.membership_changed') AND resource_type='ACCOUNT' AND target_user_id=resource_id AND organization_id IS NULL AND agreement_id IS NULL)
  OR (event_type IN('recovery.report_available','agreement.expiring') AND resource_type='AGREEMENT' AND agreement_id=resource_id)
  OR (event_type IN('claim.deadline_approaching','claim.decision_recorded') AND resource_type='CLAIM' AND agreement_id IS NOT NULL)
  OR (event_type='support.reply_available' AND resource_type='CASE' AND target_user_id IS NOT NULL AND organization_id IS NOT NULL)
  OR (event_type IN('billing.payment_failed','billing.receipt_available','activity.digest') AND resource_type='ORGANIZATION' AND organization_id=resource_id)
 )),false));
CREATE FUNCTION eb.general_event_defaults() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN IF NEW.resource_id IS NULL AND NEW.resource_type='AGREEMENT' THEN NEW.resource_id:=NEW.agreement_id;END IF;RETURN NEW;END $$;
CREATE TRIGGER general_event_defaults BEFORE INSERT ON recovery_notice_events FOR EACH ROW EXECUTE FUNCTION eb.general_event_defaults();
ALTER TABLE recovery_notice_deliveries ALTER COLUMN organization_id DROP NOT NULL;
ALTER TABLE user_notifications DROP CONSTRAINT user_notifications_category_check;
ALTER TABLE user_notifications ADD CHECK(category IN('SECURITY','LEGAL','SUPPORT','RECOVERY','CLAIM','AGREEMENT','BILLING','ACTIVITY'));
ALTER TABLE user_notifications DROP CONSTRAINT user_notifications_resource_type_check;
ALTER TABLE user_notifications ADD CHECK(resource_type IN('CASE','AGREEMENT','ACCOUNT','CLAIM','ORGANIZATION'));
ALTER TABLE user_notifications DROP CONSTRAINT notice_recipient_binding;
ALTER TABLE user_notifications ADD CHECK(recovery_event_id IS NOT NULL OR recipient_organization_id IS NULL);
ALTER TABLE notification_preferences ADD COLUMN categories jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE FUNCTION eb.valid_notice_categories(value jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path=public,pg_temp AS $$
DECLARE c record;s record;BEGIN
 IF jsonb_typeof(value)<>'object' OR octet_length(value::text)>2048 THEN RETURN false;END IF;
 FOR c IN SELECT * FROM jsonb_each(value) LOOP
  IF c.key NOT IN('security','recovery','claims','agreements','billing','support','digest') OR jsonb_typeof(c.value)<>'object' THEN RETURN false;END IF;
  FOR s IN SELECT * FROM jsonb_each(c.value) LOOP IF s.key NOT IN('email','inApp') OR jsonb_typeof(s.value)<>'boolean' THEN RETURN false;END IF;END LOOP;
 END LOOP;RETURN true;END $$;
ALTER TABLE notification_preferences ADD CHECK(eb.valid_notice_categories(categories));
CREATE FUNCTION eb.general_notification_preferences() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object('version',1,'categories',coalesce((SELECT categories FROM notification_preferences WHERE user_id=eb.user_id()),'{}'::jsonb)) $$;
CREATE FUNCTION eb.general_notification_session(target uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT session_user='exitbond_app' AND EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=target AND s.user_id=eb.user_id() AND s.revoked_at IS NULL AND s.expires_at>now() AND NOT u.disabled) $$;
CREATE FUNCTION eb.update_general_notification_preferences(value jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF eb.user_id() IS NULL OR NOT EXISTS(SELECT 1 FROM users WHERE id=eb.user_id() AND NOT disabled) OR jsonb_typeof(value) IS DISTINCT FROM 'object' OR value->'version' IS DISTINCT FROM '1'::jsonb OR NOT value?'categories' OR (SELECT count(*) FROM jsonb_object_keys(value))<>2 OR NOT eb.valid_notice_categories(value->'categories') THEN RAISE EXCEPTION 'Invalid notification preferences';END IF;
 INSERT INTO notification_preferences(user_id,categories) VALUES(eb.user_id(),value->'categories') ON CONFLICT(user_id) DO UPDATE SET categories=excluded.categories,updated_at=now();
 INSERT INTO security_events(actor_id,action) VALUES(eb.user_id(),'notification.preferences_changed');
END $$;
CREATE FUNCTION eb.notice_category(event text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
 SELECT CASE split_part(event,'.',1) WHEN 'security' THEN 'security' WHEN 'recovery' THEN 'recovery' WHEN 'claim' THEN 'claims' WHEN 'agreement' THEN 'agreements' WHEN 'billing' THEN 'billing' WHEN 'support' THEN 'support' WHEN 'activity' THEN 'digest' END $$;
CREATE FUNCTION eb.notice_category_label(event text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
 SELECT CASE split_part(event,'.',1) WHEN 'security' THEN 'SECURITY' WHEN 'recovery' THEN 'RECOVERY' WHEN 'claim' THEN 'CLAIM' WHEN 'agreement' THEN 'AGREEMENT' WHEN 'billing' THEN 'BILLING' WHEN 'support' THEN 'SUPPORT' WHEN 'activity' THEN 'ACTIVITY' END $$;
CREATE FUNCTION eb.notice_required(event text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
 SELECT event IN('security.session_revoked','security.credentials_changed','security.membership_changed','recovery.export_failed','recovery.verification_failed','claim.deadline_approaching','claim.decision_recorded','agreement.expiring','billing.payment_failed') $$;
CREATE FUNCTION eb.general_notice_enabled(actor uuid,event text,channel text,ordinal integer) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE p notification_preferences;c text:=eb.notice_category(event);configured jsonb;BEGIN
 IF c IS NULL OR channel NOT IN('EMAIL','IN_APP') THEN RETURN false;END IF;
 IF ordinal=0 AND eb.notice_required(event) THEN RETURN true;END IF;
 SELECT * INTO p FROM notification_preferences WHERE user_id=actor;
 configured:=p.categories->c->CASE WHEN channel='EMAIL' THEN 'email' ELSE 'inApp' END;
 IF configured IS NOT NULL THEN RETURN configured='true'::jsonb;END IF;
 IF c='digest' THEN RETURN false;END IF;
 IF ordinal>0 AND c='recovery' AND NOT coalesce(p.recovery_reminders,true) THEN RETURN false;END IF;
 RETURN CASE WHEN channel='EMAIL' THEN coalesce(p.optional_email,false) ELSE true END;
END $$;
CREATE OR REPLACE FUNCTION eb.notification_event_owner(event uuid,actor uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM recovery_notice_events e JOIN users u ON u.id=actor AND NOT u.disabled WHERE e.id=event AND (
  (e.resource_type='ACCOUNT' AND e.target_user_id=actor AND e.resource_id=actor)
  OR (e.resource_type='ORGANIZATION' AND eb.notification_owner(e.organization_id,actor))
  OR (e.resource_type='AGREEMENT' AND EXISTS(SELECT 1 FROM agreements a WHERE a.id=e.agreement_id AND (eb.notification_owner(a.vendor_id,actor) OR eb.notification_owner(a.customer_id,actor))))
  OR (e.resource_type='CLAIM' AND EXISTS(SELECT 1 FROM claims c JOIN agreements a ON a.id=c.agreement_id WHERE c.id=e.resource_id AND c.agreement_id=e.agreement_id AND (eb.notification_owner(a.vendor_id,actor) OR eb.notification_owner(a.customer_id,actor) OR (actor::text IN(c.policy->>'reviewer',c.policy->>'backupReviewer',c.policy->>'decisionApprover') AND eb.adjudicator_current(actor,a.id)))))
  OR (e.resource_type='CASE' AND e.target_user_id=actor AND EXISTS(SELECT 1 FROM support_cases c JOIN memberships m ON m.organization_id=c.organization_id AND m.user_id=actor AND m.revoked_at IS NULL WHERE c.id=e.resource_id AND c.submitted_by=actor AND c.organization_id=e.organization_id))
 )) $$;
DROP POLICY notice_events_party ON recovery_notice_events;
CREATE POLICY notice_events_recipient ON recovery_notice_events FOR SELECT TO exitbond_app USING(eb.notification_event_owner(id,eb.user_id()));
DROP POLICY notifications_own ON user_notifications;
CREATE POLICY notifications_own ON user_notifications TO exitbond_app USING(user_id=eb.user_id() AND (
 (recovery_event_id IS NOT NULL AND eb.notification_event_owner(recovery_event_id,eb.user_id())) OR
 (recovery_event_id IS NULL AND (resource_type='ACCOUNT' OR (resource_type='CASE' AND eb.support_access(resource_id)) OR (resource_type='AGREEMENT' AND eb.agreement_access(resource_id))))));

-- Producers write only identifiers; templates never consume document, case, invoice or audit text.
CREATE FUNCTION eb.capture_general_notice() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE event text;kind text;resource uuid;agreement uuid;org uuid;actor uuid;source text;deadline timestamptz;BEGIN
 CASE TG_TABLE_NAME
 WHEN 'sessions' THEN
  IF NEW.revoked_at IS NULL OR OLD.revoked_at IS NOT NULL THEN RETURN NEW;END IF;
  event:='security.session_revoked';kind:='ACCOUNT';resource:=NEW.user_id;actor:=NEW.user_id;source:='session:'||NEW.id;
 WHEN 'api_keys' THEN
  IF TG_OP='UPDATE' AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at THEN RETURN NEW;END IF;
  event:='security.credentials_changed';kind:='ACCOUNT';resource:=NEW.user_id;actor:=NEW.user_id;source:='api-key:'||NEW.id||':'||TG_OP;
 WHEN 'memberships' THEN
  IF TG_OP='UPDATE' AND (NEW.role,NEW.revoked_at) IS NOT DISTINCT FROM (OLD.role,OLD.revoked_at) THEN RETURN NEW;END IF;
  event:='security.membership_changed';kind:='ACCOUNT';resource:=NEW.user_id;actor:=NEW.user_id;source:='membership:'||gen_random_uuid();
 WHEN 'support_messages' THEN
  SELECT c.organization_id,c.submitted_by INTO org,actor FROM support_cases c WHERE c.id=NEW.case_id;
  IF org IS NULL OR actor IS NULL OR actor=NEW.author_id THEN RETURN NEW;END IF;
  event:='support.reply_available';kind:='CASE';resource:=NEW.case_id;source:='support:'||NEW.id;
 WHEN 'claims' THEN
  IF NEW.state<>'DECIDED' OR (TG_OP='UPDATE' AND OLD.state='DECIDED') THEN RETURN NEW;END IF;
  event:='claim.decision_recorded';kind:='CLAIM';resource:=NEW.id;agreement:=NEW.agreement_id;source:='decision:'||NEW.id||':'||NEW.revision;
 WHEN 'snapshots' THEN
  IF NEW.report IS NULL OR (TG_OP='UPDATE' AND NEW.report IS NOT DISTINCT FROM OLD.report) THEN RETURN NEW;END IF;
  event:='recovery.report_available';kind:='AGREEMENT';resource:=NEW.agreement_id;agreement:=NEW.agreement_id;source:='report:'||NEW.id||':'||encode(digest(NEW.report::text,'sha256'),'hex');
 WHEN 'billing_accounts' THEN
  IF coalesce(NEW.projection->>'status','') NOT IN('past_due','unpaid') OR (TG_OP='UPDATE' AND OLD.projection->>'status' IN('past_due','unpaid')) THEN RETURN NEW;END IF;
  event:='billing.payment_failed';kind:='ORGANIZATION';resource:=NEW.organization_id;org:=NEW.organization_id;source:='billing-failure:'||gen_random_uuid();
 WHEN 'billing_events' THEN
  IF NEW.state<>'PROCESSED' OR OLD.state='PROCESSED' OR NEW.type<>'invoice.paid' THEN RETURN NEW;END IF;
  SELECT b.organization_id INTO org FROM billing_accounts b WHERE b.stripe_customer_id=NEW.customer_id;
  IF org IS NULL THEN RETURN NEW;END IF;
  event:='billing.receipt_available';kind:='ORGANIZATION';resource:=org;source:='receipt:'||NEW.id;
 ELSE RAISE EXCEPTION 'Unsupported notice source';END CASE;
 INSERT INTO recovery_notice_events(event_type,resource_type,resource_id,agreement_id,organization_id,target_user_id,origin_key,deadline_at)
 VALUES(event,kind,resource,agreement,org,actor,source,deadline) ON CONFLICT(origin_key) DO NOTHING;
 RETURN NEW;END $$;
CREATE TRIGGER notice_session AFTER UPDATE OF revoked_at ON sessions FOR EACH ROW EXECUTE FUNCTION eb.capture_general_notice();
CREATE TRIGGER notice_api_key AFTER INSERT OR UPDATE OF revoked_at ON api_keys FOR EACH ROW EXECUTE FUNCTION eb.capture_general_notice();
CREATE TRIGGER notice_membership AFTER INSERT OR UPDATE OF role,revoked_at ON memberships FOR EACH ROW EXECUTE FUNCTION eb.capture_general_notice();
CREATE TRIGGER notice_support AFTER INSERT ON support_messages FOR EACH ROW EXECUTE FUNCTION eb.capture_general_notice();
CREATE TRIGGER notice_decision AFTER INSERT OR UPDATE ON claims FOR EACH ROW EXECUTE FUNCTION eb.capture_general_notice();
CREATE TRIGGER notice_report AFTER INSERT OR UPDATE OF report ON snapshots FOR EACH ROW EXECUTE FUNCTION eb.capture_general_notice();
CREATE TRIGGER notice_billing AFTER INSERT OR UPDATE OF projection ON billing_accounts FOR EACH ROW EXECUTE FUNCTION eb.capture_general_notice();
CREATE TRIGGER notice_receipt AFTER UPDATE OF state ON billing_events FOR EACH ROW EXECUTE FUNCTION eb.capture_general_notice();
-- Forward replacement removes the duplicate unconditional legacy support alert; audit is retained.
CREATE OR REPLACE FUNCTION eb.support_notification() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN PERFORM eb.audit_support_access(NEW.case_id,'support.reply');RETURN NEW;END $$;

CREATE FUNCTION eb.general_notice_recipients(event uuid) RETURNS TABLE(user_id uuid,organization_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT DISTINCT ON(candidate.actor) candidate.actor,candidate.org FROM recovery_notice_events e CROSS JOIN LATERAL (
  SELECT e.target_user_id AS actor,NULL::uuid AS org WHERE e.resource_type='ACCOUNT'
  UNION ALL SELECT m.user_id,m.organization_id FROM memberships m JOIN agreements a ON m.organization_id IN(a.vendor_id,a.customer_id) WHERE e.resource_type IN('AGREEMENT','CLAIM') AND a.id=e.agreement_id AND m.revoked_at IS NULL AND m.role IN('vendor_owner','customer_owner')
  UNION ALL SELECT r.user_id,NULL::uuid FROM claims c JOIN adjudicators r ON r.user_id::text IN(c.policy->>'reviewer',c.policy->>'backupReviewer',c.policy->>'decisionApprover') WHERE e.resource_type='CLAIM' AND c.id=e.resource_id
  UNION ALL SELECT e.target_user_id,e.organization_id WHERE e.resource_type='CASE'
  UNION ALL SELECT m.user_id,m.organization_id FROM memberships m WHERE e.resource_type='ORGANIZATION' AND m.organization_id=e.organization_id AND m.revoked_at IS NULL AND m.role IN('vendor_owner','customer_owner')
 ) candidate WHERE e.id=event AND candidate.actor IS NOT NULL AND eb.notification_event_owner(e.id,candidate.actor) ORDER BY candidate.actor,candidate.org NULLS LAST $$;
CREATE FUNCTION eb.materialize_general_notices() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE e recovery_notice_events;r record;made integer:=0;status text;code text;BEGIN
 SELECT * INTO e FROM recovery_notice_events WHERE fanout_state='PENDING' ORDER BY occurred_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
 IF e.id IS NULL THEN RETURN 0;END IF;
 FOR r IN SELECT p.* FROM eb.general_notice_recipients(e.id) p WHERE NOT EXISTS(SELECT 1 FROM recovery_notice_deliveries d WHERE d.event_id=e.id AND d.user_id=p.user_id AND d.ordinal=e.reminder_ordinal) LIMIT 25 LOOP
  status:='QUEUED';code:=NULL;
  IF NOT eb.general_notice_enabled(r.user_id,e.event_type,'EMAIL',e.reminder_ordinal) THEN status:='SUPPRESSED';code:='OPTIONAL_PREFERENCE';
  ELSIF NOT eb.notification_email_verified(r.user_id) THEN status:='BLOCKED';code:='EMAIL_VERIFICATION_REQUIRED';END IF;
  INSERT INTO recovery_notice_deliveries(event_id,organization_id,user_id,ordinal,state,error_code) VALUES(e.id,r.organization_id,r.user_id,e.reminder_ordinal,status,code) ON CONFLICT DO NOTHING;
  IF eb.general_notice_enabled(r.user_id,e.event_type,'IN_APP',e.reminder_ordinal) THEN
   INSERT INTO user_notifications(user_id,category,resource_type,resource_id,message_key,recovery_event_id,recipient_organization_id) VALUES(r.user_id,eb.notice_category_label(e.event_type),e.resource_type,e.resource_id,'general:'||e.event_type||':'||e.id||':'||e.reminder_ordinal,e.id,r.organization_id) ON CONFLICT DO NOTHING;
  END IF;
  IF status='BLOCKED' AND eb.notice_required(e.event_type) THEN INSERT INTO security_events(action,details) VALUES('notification.required_email_blocked',jsonb_build_object('eventId',e.id,'reason',code));END IF;
  made:=made+1;
 END LOOP;
 IF made<25 THEN
  UPDATE recovery_notice_events SET fanout_state='READY' WHERE id=e.id;
  IF eb.notice_required(e.event_type) AND NOT EXISTS(SELECT 1 FROM recovery_notice_deliveries WHERE event_id=e.id) THEN
   INSERT INTO security_events(action,details) VALUES('notification.required_recipient_unavailable',jsonb_build_object('eventId',e.id));
  END IF;
 END IF;
 RETURN made;END $$;
-- Existing038 worker cannot mis-handle generalized rows when used by an explicitly composed runtime.
CREATE OR REPLACE FUNCTION eb.materialize_recovery_notices() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT eb.materialize_general_notices() $$;

CREATE FUNCTION eb.schedule_general_notices() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE made integer:=0;n integer;BEGIN
 -- Operational reminders are one day ahead; accepted financial deadline values never change.
 INSERT INTO recovery_notice_events(event_type,resource_type,resource_id,agreement_id,origin_key,deadline_at)
 SELECT 'agreement.expiring','AGREEMENT',a.id,a.id,'expiry:'||a.id,a.coverage_end FROM agreements a WHERE a.acceptance='ACCEPTED' AND a.coverage_end>now() AND a.coverage_end<=now()+interval '1 day' AND NOT EXISTS(SELECT 1 FROM recovery_notice_events e WHERE e.origin_key='expiry:'||a.id) ORDER BY a.coverage_end,a.id LIMIT 25 ON CONFLICT(origin_key) DO NOTHING;
 GET DIAGNOSTICS n=ROW_COUNT;made:=made+n;
 WITH deadlines AS(SELECT c.id,c.agreement_id,c.state,CASE
  WHEN c.state IN('DRAFT','SUBMITTED') THEN to_timestamp((c.policy->>'noticeDeadline')::numeric/1000)
  WHEN c.state='CURE' AND c.case_data?'noticeAt' THEN to_timestamp(((c.case_data->>'noticeAt')::numeric+(c.policy->>'cureMilliseconds')::numeric+(c.policy->>'challengeMilliseconds')::numeric)/1000)
  WHEN c.state='DECIDED' AND c.case_data#>'{decision,appealDeadline}' IS NOT NULL THEN to_timestamp((c.case_data#>>'{decision,appealDeadline}')::numeric/1000) END AS due FROM claims c WHERE c.state IN('DRAFT','SUBMITTED','CURE','DECIDED'))
 INSERT INTO recovery_notice_events(event_type,resource_type,resource_id,agreement_id,origin_key,deadline_at)
 SELECT 'claim.deadline_approaching','CLAIM',d.id,d.agreement_id,'deadline:'||d.id||':'||d.state||':'||extract(epoch FROM d.due),d.due FROM deadlines d WHERE d.due>now() AND d.due<=now()+interval '1 day' AND NOT EXISTS(SELECT 1 FROM recovery_notice_events e WHERE e.origin_key='deadline:'||d.id||':'||d.state||':'||extract(epoch FROM d.due)) ORDER BY d.due,d.id LIMIT 25 ON CONFLICT(origin_key) DO NOTHING;
 GET DIAGNOSTICS n=ROW_COUNT;made:=made+n;
 INSERT INTO recovery_notice_events(event_type,resource_type,resource_id,organization_id,origin_key)
 SELECT 'activity.digest','ORGANIZATION',o.id,o.id,'digest:'||o.id||':'||to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD') FROM organizations o
 WHERE EXISTS(SELECT 1 FROM memberships m WHERE m.organization_id=o.id AND m.revoked_at IS NULL AND m.role IN('vendor_owner','customer_owner') AND (eb.general_notice_enabled(m.user_id,'activity.digest','EMAIL',0) OR eb.general_notice_enabled(m.user_id,'activity.digest','IN_APP',0)))
 AND EXISTS(SELECT 1 FROM audit_events a WHERE a.organization_id=o.id AND a.occurred_at>=(date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')-interval '1 day' AND a.occurred_at<(date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'))
 AND NOT EXISTS(SELECT 1 FROM recovery_notice_events e WHERE e.origin_key='digest:'||o.id||':'||to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD')) ORDER BY o.id LIMIT 25 ON CONFLICT(origin_key) DO NOTHING;
 GET DIAGNOSTICS n=ROW_COUNT;RETURN made+n;END $$;

CREATE FUNCTION eb.claim_general_notice() RETURNS TABLE(id uuid,lease_token uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d recovery_notice_deliveries;BEGIN
 WITH expired AS(UPDATE recovery_notice_deliveries SET state='OUTCOME_UNKNOWN',error_code='SEND_LEASE_EXPIRED',lease_until=NULL WHERE recovery_notice_deliveries.id IN(SELECT q.id FROM recovery_notice_deliveries q WHERE q.state='SENDING' AND q.lease_until<=now() ORDER BY q.lease_until FOR UPDATE SKIP LOCKED LIMIT 25) RETURNING recovery_notice_deliveries.id,attempts,state,error_code)
 INSERT INTO recovery_notice_attempts(delivery_id,attempt,outcome,error_code) SELECT expired.id,attempts,state,error_code FROM expired;
 UPDATE recovery_notice_deliveries SET state='QUEUED',lease_token=NULL,lease_until=NULL WHERE recovery_notice_deliveries.id IN(SELECT q.id FROM recovery_notice_deliveries q WHERE q.state='LEASED' AND q.lease_until<=now() ORDER BY q.lease_until FOR UPDATE SKIP LOCKED LIMIT 25);
 UPDATE recovery_notice_deliveries SET state='QUEUED',error_code=NULL,available_at=now() WHERE recovery_notice_deliveries.id IN(SELECT q.id FROM recovery_notice_deliveries q WHERE q.state='BLOCKED' AND q.error_code='EMAIL_VERIFICATION_REQUIRED' AND eb.notification_event_owner(q.event_id,q.user_id) AND eb.notification_email_verified(q.user_id) ORDER BY q.created_at FOR UPDATE SKIP LOCKED LIMIT 25);
 -- Exclude already saturated tenants before the bounded scan, then serialize and
 -- recheck admission. An older saturated tenant must not block later tenants.
 FOR d IN SELECT q.* FROM recovery_notice_deliveries q WHERE q.state IN('QUEUED','RETRY_WAIT') AND q.available_at<=now()
 AND (SELECT count(*) FROM recovery_notice_deliveries active WHERE coalesce(active.organization_id,active.user_id)=coalesce(q.organization_id,q.user_id) AND active.state IN('LEASED','SENDING') AND active.lease_until>now())<5
 ORDER BY q.available_at,q.id FOR UPDATE OF q SKIP LOCKED LIMIT 25 LOOP
  IF NOT pg_try_advisory_xact_lock(hashtextextended('notice:'||coalesce(d.organization_id,d.user_id)::text,0)) THEN CONTINUE;END IF;
  IF (SELECT count(*) FROM recovery_notice_deliveries q WHERE coalesce(q.organization_id,q.user_id)=coalesce(d.organization_id,d.user_id) AND q.state IN('LEASED','SENDING') AND q.lease_until>now())>=5 THEN CONTINUE;END IF;
  IF NOT eb.notification_event_owner(d.event_id,d.user_id) THEN UPDATE recovery_notice_deliveries SET state='CANCELLED',error_code='AUTHORITY_REVOKED' WHERE recovery_notice_deliveries.id=d.id;CONTINUE;END IF;
  UPDATE recovery_notice_deliveries SET state='LEASED',lease_token=gen_random_uuid(),lease_until=now()+interval '1 minute' WHERE recovery_notice_deliveries.id=d.id RETURNING * INTO d;
  RETURN QUERY SELECT d.id,d.lease_token;RETURN;
 END LOOP;END $$;
CREATE OR REPLACE FUNCTION eb.begin_recovery_notice_send(target uuid,token uuid) RETURNS TABLE(email text,agreement_id uuid,event_type text,occurred_at timestamptz,ordinal integer,attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d recovery_notice_deliveries;e recovery_notice_events;c claims;due timestamptz;current_notice boolean:=true;BEGIN
 SELECT * INTO d FROM recovery_notice_deliveries WHERE id=target FOR UPDATE;
 IF d.id IS NULL OR d.state<>'LEASED' OR d.lease_token IS DISTINCT FROM token OR d.lease_until<=now() THEN RETURN;END IF;
 SELECT * INTO e FROM recovery_notice_events WHERE id=d.event_id;
 IF NOT eb.notification_event_owner(d.event_id,d.user_id) THEN UPDATE recovery_notice_deliveries SET state='CANCELLED',error_code='AUTHORITY_REVOKED',lease_until=NULL WHERE id=d.id;RETURN;END IF;
 IF NOT eb.general_notice_enabled(d.user_id,e.event_type,'EMAIL',d.ordinal) THEN UPDATE recovery_notice_deliveries SET state='SUPPRESSED',error_code='OPTIONAL_PREFERENCE',lease_until=NULL WHERE id=d.id;RETURN;END IF;
 IF NOT eb.notification_email_verified(d.user_id) THEN UPDATE recovery_notice_deliveries SET state='BLOCKED',error_code='EMAIL_VERIFICATION_REQUIRED',lease_until=NULL WHERE id=d.id;RETURN;END IF;
 IF e.deadline_at IS NOT NULL AND e.deadline_at<=now() THEN UPDATE recovery_notice_deliveries SET state='CANCELLED',error_code='DEADLINE_ELAPSED',lease_until=NULL WHERE id=d.id;RETURN;END IF;
 -- Recheck the underlying condition at send admission, not just at scheduling.
 -- Initial failure notices remain historical facts; optional reminders must still be useful.
 IF e.event_type='claim.deadline_approaching' THEN
  SELECT claim.* INTO c FROM claims claim WHERE claim.id=e.resource_id AND claim.agreement_id=e.agreement_id FOR SHARE OF claim;
  due:=CASE
   WHEN c.state IN('DRAFT','SUBMITTED') THEN to_timestamp((c.policy->>'noticeDeadline')::numeric/1000)
   WHEN c.state='CURE' AND c.case_data?'noticeAt' THEN to_timestamp(((c.case_data->>'noticeAt')::numeric+(c.policy->>'cureMilliseconds')::numeric+(c.policy->>'challengeMilliseconds')::numeric)/1000)
   WHEN c.state='DECIDED' AND c.case_data#>'{decision,appealDeadline}' IS NOT NULL THEN to_timestamp((c.case_data#>>'{decision,appealDeadline}')::numeric/1000) END;
  current_notice:=c.id IS NOT NULL AND c.state=split_part(e.origin_key,':',3) AND due IS NOT NULL AND due=e.deadline_at AND due>now();
 ELSIF e.event_type='agreement.expiring' THEN
  PERFORM 1 FROM agreements a WHERE a.id=e.agreement_id AND a.acceptance='ACCEPTED' AND a.coverage_end=e.deadline_at AND a.coverage_end>now() FOR SHARE;
  current_notice:=FOUND;
 ELSIF d.ordinal>0 AND e.event_type IN('recovery.export_failed','recovery.verification_failed') THEN
  PERFORM 1 FROM agreements a WHERE a.id=e.agreement_id AND a.recovery_status<>'HEALTHY' FOR SHARE;
  current_notice:=FOUND;
  IF current_notice AND e.job_kind='EXPORT' THEN
   PERFORM 1 FROM recovery_jobs j WHERE j.id=e.job_id AND j.agreement_id=e.agreement_id AND j.state IN('FAILED','BLOCKED') FOR SHARE;
   current_notice:=FOUND;
  ELSIF current_notice AND e.job_kind='DRILL' THEN
   PERFORM 1 FROM recovery_drill_jobs j JOIN snapshots s ON s.id=j.snapshot_id WHERE j.id=e.job_id AND s.agreement_id=e.agreement_id AND j.state IN('FAILED','BLOCKED') FOR SHARE OF j,s;
   current_notice:=FOUND;
  ELSE current_notice:=false;END IF;
 END IF;
 IF current_notice IS NOT TRUE THEN UPDATE recovery_notice_deliveries SET state='CANCELLED',error_code='NOTICE_NO_LONGER_CURRENT',lease_until=NULL WHERE id=d.id;RETURN;END IF;
 UPDATE recovery_notice_deliveries SET state='SENDING',attempts=attempts+1,lease_until=now()+interval '1 minute' WHERE id=d.id;
 RETURN QUERY SELECT u.email,e.agreement_id,e.event_type,e.occurred_at,d.ordinal,d.attempts+1 FROM users u WHERE u.id=d.user_id;
END $$;
CREATE FUNCTION eb.begin_general_notice_send(target uuid,token uuid,profile uuid) RETURNS TABLE(send_id uuid,email text,resource_id uuid,resource_type text,event_type text,occurred_at timestamptz,deadline_at timestamptz,ordinal integer,attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE mail record;e recovery_notice_events;BEGIN
 SELECT * INTO mail FROM eb.begin_ses_notice_send(target,token,profile);
 IF mail.send_id IS NULL THEN RETURN;END IF;
 SELECT n.* INTO e FROM recovery_notice_events n JOIN recovery_notice_deliveries d ON d.event_id=n.id WHERE d.id=target;
 RETURN QUERY SELECT mail.send_id,mail.email,e.resource_id,e.resource_type,e.event_type,e.occurred_at,e.deadline_at,mail.ordinal,mail.attempt;END $$;

-- Keep038 receipt matching, suppression and immutable original SMTP facts. Only the
-- notification resource projection expands; no provider fact permits automatic replay.
CREATE OR REPLACE FUNCTION eb.process_ses_feedback() RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE r notification_ses_receipts;s notification_ses_sends;d recovery_notice_deliveries;u users;failure text;BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'SES worker required';END IF;
 SELECT n.* INTO r FROM notification_ses_receipts n JOIN notification_ses_receipt_work w ON w.receipt_id=n.id WHERE w.state='PENDING' ORDER BY n.received_at,n.id FOR UPDATE OF w SKIP LOCKED LIMIT 1;
 IF r.id IS NULL THEN RETURN 'IDLE';END IF;
 SELECT * INTO s FROM notification_ses_sends WHERE id=r.correlation_id FOR UPDATE;
 IF s.id IS NULL THEN failure:='UNMATCHED';
 ELSIF s.profile_id<>r.profile_id OR s.recipient_digest<>r.recipient_digest OR r.occurred_at<s.started_at-interval '5 minutes' OR (s.provider_message_id IS NOT NULL AND s.provider_message_id<>r.provider_message_id) THEN failure:='CONFLICT';
 ELSE
  SELECT * INTO d FROM recovery_notice_deliveries WHERE id=s.delivery_id FOR SHARE;SELECT * INTO u FROM users WHERE id=s.user_id FOR SHARE;
  IF u.disabled OR encode(digest(u.email,'sha256'),'hex')<>s.recipient_digest OR NOT eb.notification_event_owner(d.event_id,u.id) THEN failure:='STALE_RECIPIENT';END IF;
 END IF;
 IF failure IS NOT NULL THEN
  IF failure='STALE_RECIPIENT' AND r.kind IN('HARD_BOUNCE','COMPLAINT') THEN INSERT INTO notification_email_suppressions(user_id,recipient_digest,reason,receipt_id) VALUES(s.user_id,s.recipient_digest,r.kind,r.id) ON CONFLICT DO NOTHING;END IF;
  UPDATE notification_ses_receipt_work SET state=failure,reason=failure,processed_at=now() WHERE receipt_id=r.id;
  INSERT INTO security_events(action,details) VALUES('notification.provider_receipt_quarantined',jsonb_build_object('receiptId',r.id,'reason',failure));RETURN failure;
 END IF;
 BEGIN UPDATE notification_ses_sends SET provider_message_id=coalesce(provider_message_id,r.provider_message_id) WHERE id=s.id;
 EXCEPTION WHEN unique_violation THEN
  UPDATE notification_ses_receipt_work SET state='CONFLICT',reason='PROVIDER_ID_ALREADY_BOUND',processed_at=now() WHERE receipt_id=r.id;
  INSERT INTO security_events(action,details) VALUES('notification.provider_receipt_quarantined',jsonb_build_object('receiptId',r.id,'reason','PROVIDER_ID_ALREADY_BOUND'));RETURN 'CONFLICT';END;
 INSERT INTO notification_ses_feedback(send_id,provider_acceptance_observed_at,last_receipt_id) VALUES(s.id,r.received_at,r.id)
 ON CONFLICT(send_id) DO UPDATE SET provider_acceptance_observed_at=least(notification_ses_feedback.provider_acceptance_observed_at,excluded.provider_acceptance_observed_at),last_receipt_id=excluded.last_receipt_id;
 UPDATE notification_ses_feedback SET
 mail_server_delivery_at=CASE WHEN r.kind='DELIVERY' THEN greatest(mail_server_delivery_at,r.occurred_at) ELSE mail_server_delivery_at END,
 hard_bounce_at=CASE WHEN r.kind='HARD_BOUNCE' THEN greatest(hard_bounce_at,r.occurred_at) ELSE hard_bounce_at END,
 transient_bounce_at=CASE WHEN r.kind='TRANSIENT_BOUNCE' THEN greatest(transient_bounce_at,r.occurred_at) ELSE transient_bounce_at END,
 undetermined_bounce_at=CASE WHEN r.kind='UNDETERMINED_BOUNCE' THEN greatest(undetermined_bounce_at,r.occurred_at) ELSE undetermined_bounce_at END,
 complaint_at=CASE WHEN r.kind='COMPLAINT' THEN greatest(complaint_at,r.occurred_at) ELSE complaint_at END WHERE send_id=s.id;
 IF r.kind IN('HARD_BOUNCE','COMPLAINT') THEN INSERT INTO notification_email_suppressions(user_id,recipient_digest,reason,receipt_id) VALUES(s.user_id,s.recipient_digest,r.kind,r.id) ON CONFLICT DO NOTHING;END IF;
 IF r.kind NOT IN('SEND','DELIVERY') THEN
  INSERT INTO user_notifications(user_id,category,resource_type,resource_id,message_key,recovery_event_id,recipient_organization_id)
  SELECT d.user_id,eb.notice_category_label(e.event_type),e.resource_type,e.resource_id,'general:email_feedback:'||s.id||':'||r.kind,e.id,d.organization_id FROM recovery_notice_events e WHERE e.id=d.event_id ON CONFLICT DO NOTHING;
 END IF;
 UPDATE notification_ses_receipt_work SET state='APPLIED',processed_at=now() WHERE receipt_id=r.id;
 INSERT INTO security_events(action,details) VALUES('notification.provider_feedback_applied',jsonb_build_object('receiptId',r.id,'sendId',s.id,'kind',r.kind));RETURN 'APPLIED';END $$;

REVOKE ALL ON FUNCTION eb.general_event_defaults(),eb.valid_notice_categories(jsonb),eb.general_notification_preferences(),eb.update_general_notification_preferences(jsonb),eb.notice_category(text),eb.notice_category_label(text),eb.notice_required(text),eb.general_notice_enabled(uuid,text,text,integer),eb.capture_general_notice(),eb.general_notice_recipients(uuid),eb.materialize_general_notices(),eb.schedule_general_notices(),eb.claim_general_notice(),eb.begin_general_notice_send(uuid,uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eb.general_notification_session(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.general_notification_session(uuid) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.valid_notice_categories(jsonb),eb.general_notification_preferences(),eb.update_general_notification_preferences(jsonb) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.materialize_general_notices(),eb.schedule_general_notices(),eb.claim_general_notice(),eb.begin_general_notice_send(uuid,uuid,uuid) TO exitbond_worker;
-- Old038 worker code must fail closed rather than consume a new-category event with
-- the recovery-only transport contract. The new definer wrapper retains access.
REVOKE EXECUTE ON FUNCTION eb.claim_recovery_notice(),eb.begin_ses_notice_send(uuid,uuid,uuid) FROM exitbond_worker;
-- No sender profiles, identity issuers, legal content, human grants or approval flags are created.
