-- Candidate034 coherent fresh-baseline validation: original reviewed functions plus forward corrections001/002.
-- Not under migration autodiscovery until fresh replay and targeted behavior checks pass.
ALTER TABLE snapshots ADD COLUMN drill_resource_assessment jsonb;
CREATE OR REPLACE FUNCTION eb.preserve_snapshot_recipients() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$ BEGIN
 IF OLD.encryption_recipient_fingerprints IS DISTINCT FROM NEW.encryption_recipient_fingerprints OR OLD.drill_resource_assessment IS DISTINCT FROM NEW.drill_resource_assessment THEN RAISE EXCEPTION 'Actual export encryption and resource metadata are immutable';END IF;RETURN NEW;END $$;
CREATE FUNCTION eb.drill_resource_valid(v jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path=public,pg_temp AS $$ BEGIN
 RETURN coalesce(v->>'format'='exitbond-drill-resource-assessment-v1' AND v->>'profileId'='isolated-age-small-v1'
 AND (v->>'encryptedBytes')::bigint BETWEEN 1 AND 134217728 AND (v->>'logicalBytes')::bigint BETWEEN 0 AND 134217728
 AND (v->>'maximumObjectBytes')::bigint BETWEEN 0 AND 16777216 AND (v->>'manifestBytes')::bigint BETWEEN 1 AND 1048576
 AND (v->>'fileCount')::integer BETWEEN 2 AND 2001 AND (v->>'objectCount')::integer BETWEEN 1 AND 2000
 AND (v->>'reportTests')::integer BETWEEN ((v->>'objectCount')::integer*3) AND 10000 AND (v->>'reportBytesUpperBound')::bigint BETWEEN 1 AND 786432,false);
 EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN RETURN false;END $$;
CREATE FUNCTION eb.drill_resource_current(v jsonb) RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=public,pg_temp AS $$ BEGIN
 RETURN coalesce(eb.drill_resource_valid(v) AND (v->>'snapshotObservedEnd')::timestamptz<=now() AND (v->>'snapshotExpiresAt')::timestamptz>now(),false);
 EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN false;END $$;
CREATE FUNCTION eb.drill_canonical_json(v jsonb) RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path=public,pg_temp AS $$
 SELECT CASE jsonb_typeof(v) WHEN 'object' THEN '{'||coalesce((SELECT string_agg(to_jsonb(key)::text||':'||eb.drill_canonical_json(value),',' ORDER BY key COLLATE "C") FROM jsonb_each(v)),'')||'}'
 WHEN 'array' THEN '['||coalesce((SELECT string_agg(eb.drill_canonical_json(value),',' ORDER BY ordinal) FROM jsonb_array_elements(v) WITH ORDINALITY e(value,ordinal)),'')||']' ELSE v::text END $$;
CREATE FUNCTION eb.standing_fresh_owner(org uuid,sid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT session_user='exitbond_app' AND eb.role(org)='customer_owner' AND EXISTS(SELECT 1 FROM sessions s WHERE s.id=sid AND s.user_id=eb.user_id() AND s.revoked_at IS NULL AND s.expires_at>now() AND s.mfa AND s.assurance_policy='OIDC_ACR2_V1' AND s.auth_time<=now() AND s.auth_time>=now()-interval '5 minutes') $$;

CREATE TABLE standing_drill_authorities(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),agreement_id uuid NOT NULL REFERENCES agreements(id),customer_id uuid NOT NULL REFERENCES organizations(id),approved_by uuid NOT NULL REFERENCES users(id),approval_session uuid NOT NULL REFERENCES sessions(id),
 consent_text text NOT NULL CHECK(octet_length(consent_text)<=65536),consent jsonb NOT NULL,consent_digest text NOT NULL CHECK(consent_digest~'^[a-f0-9]{64}$'),
 terms_digest text NOT NULL,terms_version integer NOT NULL,scope_digest text NOT NULL,
 starts_at timestamptz NOT NULL,expires_at timestamptz NOT NULL,due_anchor timestamptz NOT NULL,cadence_hours integer NOT NULL CHECK(cadence_hours BETWEEN 1 AND 2160),
 max_runs integer NOT NULL CHECK(max_runs BETWEEN 1 AND 100),slot_count integer NOT NULL CHECK(slot_count BETWEEN 1 AND 100),consumed_runs integer NOT NULL DEFAULT 0 CHECK(consumed_runs BETWEEN 0 AND 100),
 per_run_transport_budget bigint NOT NULL CHECK(per_run_transport_budget BETWEEN 268435456 AND 2147483648),total_transport_budget bigint NOT NULL,
 reserved_transport_bytes bigint NOT NULL DEFAULT 0 CHECK(reserved_transport_bytes>=0),accounted_transport_bytes bigint NOT NULL DEFAULT 0 CHECK(accounted_transport_bytes>=0),
 state text NOT NULL DEFAULT 'ACTIVE' CHECK(state IN('ACTIVE','PAUSED','REVOKED')),revision integer NOT NULL DEFAULT 1,last_assurance_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(consent=consent_text::jsonb),CHECK(consent_digest=encode(digest(convert_to(consent_text,'UTF8'),'sha256'),'hex')),
 CHECK(starts_at<expires_at AND expires_at<=created_at+interval '30 days'),CHECK(slot_count<=max_runs AND consumed_runs<=slot_count),
 CHECK(total_transport_budget BETWEEN per_run_transport_budget*slot_count AND per_run_transport_budget*max_runs),CHECK(reserved_transport_bytes+accounted_transport_bytes<=total_transport_budget)
);
CREATE INDEX standing_drill_authority_agreement ON standing_drill_authorities(agreement_id,created_at,id);
CREATE UNIQUE INDEX one_live_standing_authority ON standing_drill_authorities(agreement_id) WHERE state IN('ACTIVE','PAUSED');
CREATE TABLE standing_drill_requests(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),authority_id uuid NOT NULL REFERENCES standing_drill_authorities(id),slot integer NOT NULL CHECK(slot BETWEEN 0 AND 99),due_at timestamptz NOT NULL,execution_not_after timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'PENDING' CHECK(state IN('PENDING','WAITING_SNAPSHOT','WAITING_ENVELOPE','QUEUED','RUNNING','SUCCEEDED','FAILED','MISSED','CANCEL_REQUESTED','CANCELLED')),
 snapshot_id uuid REFERENCES snapshots(id),grant_id uuid UNIQUE REFERENCES drill_grants(id),job_id uuid UNIQUE REFERENCES recovery_drill_jobs(id),
 reserved_transport_bytes bigint NOT NULL DEFAULT 0 CHECK(reserved_transport_bytes>=0),accounted_transport_bytes bigint NOT NULL DEFAULT 0 CHECK(accounted_transport_bytes>=0),
 lease_token uuid,lease_until timestamptz,lease_attempt integer NOT NULL DEFAULT 0,ciphertext_digest text,
 error_code text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(authority_id,slot),CHECK(due_at<execution_not_after),CHECK((snapshot_id IS NULL)=(grant_id IS NULL) AND(grant_id IS NULL)=(job_id IS NULL))
);
CREATE INDEX standing_drill_requests_due ON standing_drill_requests(due_at,authority_id) WHERE state IN('PENDING','WAITING_SNAPSHOT','WAITING_ENVELOPE','QUEUED','RUNNING','CANCEL_REQUESTED');
CREATE TABLE standing_drill_keys(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),authority_id uuid NOT NULL REFERENCES standing_drill_authorities(id),key_hash text NOT NULL UNIQUE CHECK(key_hash~'^[a-f0-9]{64}$'),prefix text NOT NULL CHECK(prefix~'^ebd_[A-Za-z0-9_-]{8}$'),
 created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL,revoked_at timestamptz,last_used_at timestamptz
);
CREATE TABLE standing_drill_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,authority_id uuid NOT NULL REFERENCES standing_drill_authorities(id),request_id uuid REFERENCES standing_drill_requests(id),code text NOT NULL CHECK(code~'^[A-Z0-9_]{1,100}$'),details jsonb NOT NULL DEFAULT '{}'::jsonb,occurred_at timestamptz NOT NULL DEFAULT clock_timestamp());
ALTER TABLE standing_drill_authorities ENABLE ROW LEVEL SECURITY;ALTER TABLE standing_drill_requests ENABLE ROW LEVEL SECURITY;ALTER TABLE standing_drill_keys ENABLE ROW LEVEL SECURITY;ALTER TABLE standing_drill_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY standing_authority_owner ON standing_drill_authorities FOR SELECT USING(eb.role(customer_id)='customer_owner');
CREATE POLICY standing_request_owner ON standing_drill_requests FOR SELECT USING(EXISTS(SELECT 1 FROM standing_drill_authorities a WHERE a.id=authority_id AND eb.role(a.customer_id)='customer_owner'));
CREATE POLICY standing_key_owner ON standing_drill_keys FOR SELECT USING(EXISTS(SELECT 1 FROM standing_drill_authorities a WHERE a.id=authority_id AND eb.role(a.customer_id)='customer_owner'));
CREATE POLICY standing_event_owner ON standing_drill_events FOR SELECT USING(EXISTS(SELECT 1 FROM standing_drill_authorities a WHERE a.id=authority_id AND eb.role(a.customer_id)='customer_owner'));
GRANT SELECT ON standing_drill_authorities,standing_drill_requests,standing_drill_events TO exitbond_app;
GRANT SELECT(id,authority_id,prefix,created_by,created_at,expires_at,revoked_at,last_used_at) ON standing_drill_keys TO exitbond_app;
ALTER TABLE drill_grants ADD COLUMN standing_authority_id uuid REFERENCES standing_drill_authorities(id);
ALTER TABLE drill_grants ADD COLUMN approval_source text NOT NULL DEFAULT 'PER_SNAPSHOT_MFA' CHECK(approval_source IN('PER_SNAPSHOT_MFA','FINITE_STANDING_AUTHORITY'));
ALTER TABLE drill_grants ADD COLUMN transport_budget bigint NOT NULL DEFAULT 2147483648 CHECK(transport_budget BETWEEN 268435456 AND 2147483648);
ALTER TABLE isolated_drill_dispatches ADD COLUMN terminal_confirmed boolean NOT NULL DEFAULT false;
ALTER TABLE recovery_schedules ADD COLUMN drill_mode text NOT NULL DEFAULT 'LEGACY' CHECK(drill_mode IN('LEGACY','STANDING'));

CREATE FUNCTION eb.preserve_standing_consent() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$ BEGIN
 IF (OLD.agreement_id,OLD.customer_id,OLD.approved_by,OLD.approval_session,OLD.consent_text,OLD.consent,OLD.consent_digest,OLD.terms_digest,OLD.terms_version,OLD.scope_digest,OLD.starts_at,OLD.expires_at,OLD.due_anchor,OLD.cadence_hours,OLD.max_runs,OLD.slot_count,OLD.per_run_transport_budget,OLD.total_transport_budget,OLD.created_at) IS DISTINCT FROM
 (NEW.agreement_id,NEW.customer_id,NEW.approved_by,NEW.approval_session,NEW.consent_text,NEW.consent,NEW.consent_digest,NEW.terms_digest,NEW.terms_version,NEW.scope_digest,NEW.starts_at,NEW.expires_at,NEW.due_anchor,NEW.cadence_hours,NEW.max_runs,NEW.slot_count,NEW.per_run_transport_budget,NEW.total_transport_budget,NEW.created_at) THEN RAISE EXCEPTION 'Standing consent is immutable; new authority requires new approval';END IF;
 IF NEW.consumed_runs<OLD.consumed_runs OR NEW.accounted_transport_bytes<OLD.accounted_transport_bytes OR(OLD.state='REVOKED' AND NEW.state<>'REVOKED') THEN RAISE EXCEPTION 'Consumed authority cannot be restored';END IF;RETURN NEW;END $$;
CREATE TRIGGER preserve_standing_consent BEFORE UPDATE ON standing_drill_authorities FOR EACH ROW EXECUTE FUNCTION eb.preserve_standing_consent();
CREATE FUNCTION eb.standing_owner_live(aid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM standing_drill_authorities a JOIN memberships m ON m.organization_id=a.customer_id AND m.user_id=a.approved_by JOIN users u ON u.id=m.user_id JOIN agreements g ON g.id=a.agreement_id WHERE a.id=aid AND m.role='customer_owner' AND m.revoked_at IS NULL AND NOT u.disabled AND g.acceptance='ACCEPTED' AND g.terms_digest=a.terms_digest AND g.version=a.terms_version) $$;
CREATE FUNCTION eb.standing_execution_valid(aid uuid,rid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM standing_drill_authorities a JOIN standing_drill_requests r ON r.authority_id=a.id WHERE a.id=aid AND r.id=rid AND a.state='ACTIVE' AND a.starts_at<=now() AND a.expires_at>now() AND r.due_at<=now() AND r.execution_not_after>now() AND r.state IN('WAITING_ENVELOPE','QUEUED','RUNNING') AND eb.standing_owner_live(a.id)) $$;

CREATE FUNCTION eb.create_standing_authority(serialized text,consent_hash text,sid uuid) RETURNS standing_drill_authorities LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE c jsonb:=serialized::jsonb;a agreements;s recovery_schedules;baseline snapshots;result standing_drill_authorities;entry jsonb;idx integer:=0;due timestamptz;deadline timestamptz;first_due timestamptz;starts timestamptz;ends timestamptz;cadence integer;slots integer;BEGIN
 SELECT * INTO a FROM agreements WHERE id=(c->>'agreementId')::uuid FOR UPDATE;
 IF a.id IS NULL OR NOT eb.standing_fresh_owner(a.customer_id,sid) OR a.acceptance<>'ACCEPTED' THEN RAISE EXCEPTION 'Fresh customer owner consent required' USING ERRCODE='42501';END IF;
 SELECT * INTO s FROM recovery_schedules WHERE agreement_id=a.id FOR UPDATE;
 IF s.agreement_id IS NULL THEN RAISE EXCEPTION 'Explicit durable recovery schedule required' USING ERRCODE='23514';END IF;
 starts:=(c->>'startsAt')::timestamptz;ends:=(c->>'expiresAt')::timestamptz;cadence:=(a.terms->>'testScheduleHours')::integer;slots:=jsonb_array_length(c->'slots');
 IF coalesce(c->>'format'<>'exitbond-standing-drill-consent-v1' OR c->>'profileId'<>'isolated-age-small-v1' OR c->>'customerOrganizationId'<>a.customer_id::text OR c->>'termsDigest'<>a.terms_digest OR(c->>'termsVersion')::integer<>a.version OR c->>'scopeDigest'<>encode(digest(convert_to(eb.drill_canonical_json(a.terms->'scope'),'UTF8'),'sha256'),'hex')
 OR(c->>'cadenceHours')::integer<>cadence OR(c->>'dueAnchor')::timestamptz<>date_trunc('milliseconds',s.next_test_at)
 OR starts<now() OR starts<a.coverage_start OR ends>a.coverage_end OR ends>now()+interval '30 days' OR starts>=ends
 OR c->>'recipientFingerprint'=c->>'customerRecipientFingerprint' OR NOT(a.terms->'scope'->'recipientFingerprints' ? (c->>'recipientFingerprint')) OR NOT(a.terms->'scope'->'recipientFingerprints' ? (c->>'customerRecipientFingerprint'))
 OR c->'acceptedRecipientFingerprints' IS DISTINCT FROM(SELECT jsonb_agg(v ORDER BY v) FROM jsonb_array_elements_text(a.terms->'scope'->'recipientFingerprints') v)
 OR c->>'operationalDeadlinePolicy'<>'NEXT_DUE_OR_AUTHORITY_EXPIRY_NOT_LEGAL_OR_REPORT_EXPIRY' OR c->>'missedSlotsConsumeRuns'<>'true' OR c->>'unknownLaunchRetainsTransportReservation'<>'true' OR c->>'noPlaintextRecall'<>'true' OR c->>'noAutomaticRenewal'<>'true'
 OR(c->>'maximumEncryptedArtifactBytes')::bigint<>134217728 OR(c->>'maximumLogicalBytes')::bigint<>134217728 OR(c->>'maximumReportBytes')::bigint<>786432 OR(c->>'maximumReportTests')::integer<>10000
 OR c->>'transportMeasure'<>'request-json-plus-max-response-or-denial-json-v1' OR(c->>'maximumAuthorizationChecks')::integer<>20000
 OR c->>'wrappingKeyArn' !~ '^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/[a-f0-9-]{36}$' OR c->>'wrappingKeyFingerprint' !~ '^[a-f0-9]{64}$'
 OR slots NOT BETWEEN 1 AND 100 OR(c->>'maxRuns')::integer<slots,true) THEN RAISE EXCEPTION 'Standing consent does not match exact accepted scope, schedule and finite profile' USING ERRCODE='23514';END IF;
 SELECT * INTO baseline FROM snapshots WHERE agreement_id=a.id ORDER BY created_at DESC,id DESC LIMIT 1 FOR SHARE;
 IF baseline.id IS NULL OR baseline.state NOT IN('EXPORTED','VERIFIED','STALE') OR NOT eb.drill_resource_current(baseline.drill_resource_assessment)
 OR c->>'baselineSnapshotId' IS DISTINCT FROM baseline.id::text OR c->>'baselineManifestDigest' IS DISTINCT FROM baseline.manifest_digest OR c->'baselineAssessment' IS DISTINCT FROM baseline.drill_resource_assessment
 OR (SELECT jsonb_agg(v ORDER BY v) FROM jsonb_array_elements_text(baseline.encryption_recipient_fingerprints) v) IS DISTINCT FROM c->'acceptedRecipientFingerprints' THEN RAISE EXCEPTION 'Current exact resource baseline required; future scope is reassessed' USING ERRCODE='23514';END IF;
 first_due:=date_trunc('milliseconds',s.next_test_at)+make_interval(secs=>greatest(0,ceil(extract(epoch FROM starts-date_trunc('milliseconds',s.next_test_at))/(cadence*3600)))*cadence*3600);
 IF slots<>ceil(extract(epoch FROM ends-first_due)/(cadence*3600))::integer THEN RAISE EXCEPTION 'All due slots must be disclosed';END IF;
 INSERT INTO standing_drill_authorities(agreement_id,customer_id,approved_by,approval_session,consent_text,consent,consent_digest,terms_digest,terms_version,scope_digest,starts_at,expires_at,due_anchor,cadence_hours,max_runs,slot_count,per_run_transport_budget,total_transport_budget,last_assurance_at)
 VALUES(a.id,a.customer_id,eb.user_id(),sid,serialized,c,consent_hash,a.terms_digest,a.version,c->>'scopeDigest',starts,ends,date_trunc('milliseconds',s.next_test_at),cadence,(c->>'maxRuns')::integer,slots,(c->>'perRunTransportBudget')::bigint,(c->>'totalTransportBudget')::bigint,(SELECT auth_time FROM sessions WHERE id=sid)) RETURNING * INTO result;
 FOR entry IN SELECT value FROM jsonb_array_elements(c->'slots') LOOP
  due:=first_due+make_interval(hours=>cadence*idx);deadline:=least(due+make_interval(hours=>cadence),ends);
  IF coalesce((entry->>'index')::integer<>idx OR(entry->>'dueAt')::timestamptz<>due OR(entry->>'executionNotAfter')::timestamptz<>deadline,true) THEN RAISE EXCEPTION 'Operational due slot changed';END IF;
  INSERT INTO standing_drill_requests(authority_id,slot,due_at,execution_not_after) VALUES(result.id,idx,due,deadline);idx:=idx+1;
 END LOOP;
 UPDATE recovery_schedules SET drill_mode='STANDING',revision=revision+1 WHERE agreement_id=a.id;
 INSERT INTO standing_drill_events(authority_id,code,details) VALUES(result.id,'FINITE_CONSENT_APPROVED',jsonb_build_object('consentDigest',consent_hash,'sessionId',sid,'slotCount',slots));
 PERFORM eb.audit(a.customer_id,'drill.standing.approved',result.id::text,jsonb_build_object('consentDigest',consent_hash,'slotCount',slots,'independentCustomerKeyNotSupplied',true));RETURN result;
END $$;

CREATE FUNCTION eb.change_standing_authority(target uuid,next_state text,expected integer,sid uuid) RETURNS standing_drill_authorities LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE a standing_drill_authorities;r standing_drill_requests;auth_time_value timestamptz;BEGIN
 SELECT * INTO a FROM standing_drill_authorities WHERE id=target FOR UPDATE;
 IF a.id IS NULL OR NOT eb.standing_fresh_owner(a.customer_id,sid) OR a.approved_by<>eb.user_id() OR a.revision<>expected OR next_state NOT IN('ACTIVE','PAUSED','REVOKED') OR a.state='REVOKED' THEN RAISE EXCEPTION 'Standing authority state change denied' USING ERRCODE='42501';END IF;
 SELECT auth_time INTO auth_time_value FROM sessions WHERE id=sid;
 IF next_state='ACTIVE' AND(a.state<>'PAUSED' OR a.expires_at<=now() OR auth_time_value<=a.last_assurance_at OR NOT eb.standing_owner_live(a.id)) THEN RAISE EXCEPTION 'A new current owner step-up and unexpired original authority are required' USING ERRCODE='23514';END IF;
 IF next_state='PAUSED' AND a.state<>'ACTIVE' THEN RAISE EXCEPTION 'Only active authority may pause';END IF;
 FOR r IN SELECT * FROM standing_drill_requests WHERE authority_id=a.id AND state='PENDING' AND due_at<=now() FOR UPDATE LOOP
  UPDATE standing_drill_requests SET state='MISSED',error_code='AUTHORITY_PAUSE_SKIPPED_SLOT',updated_at=now() WHERE id=r.id;
  UPDATE standing_drill_authorities SET consumed_runs=consumed_runs+1 WHERE id=a.id;
 END LOOP;
 IF next_state<>'ACTIVE' THEN
  UPDATE standing_drill_requests SET state='CANCEL_REQUESTED',lease_token=NULL,lease_until=NULL,error_code='STANDING_AUTHORITY_'||next_state,updated_at=now() WHERE authority_id=a.id AND state IN('WAITING_SNAPSHOT','WAITING_ENVELOPE','QUEUED','RUNNING');
  UPDATE drill_grants SET state='REVOKED',revoked_at=coalesce(revoked_at,now()) WHERE standing_authority_id=a.id AND state<>'REVOKED';
  UPDATE recovery_drill_jobs SET state='CANCELLED',error_code='STANDING_AUTHORITY_'||next_state,lease_until=NULL,updated_at=now() WHERE requested_grant_id IN(SELECT id FROM drill_grants WHERE standing_authority_id=a.id) AND state IN('WAITING_DEPENDENCY','QUEUED','RUNNING');
 END IF;
 IF next_state='REVOKED' THEN
  WITH retired AS(UPDATE standing_drill_requests SET state='CANCELLED',error_code='FUTURE_AUTHORITY_REVOKED',updated_at=now() WHERE authority_id=a.id AND state='PENDING' RETURNING id)
  UPDATE standing_drill_authorities SET consumed_runs=consumed_runs+(SELECT count(*) FROM retired) WHERE id=a.id;
 END IF;
 UPDATE standing_drill_authorities SET state=next_state,last_assurance_at=CASE WHEN next_state='ACTIVE' THEN auth_time_value ELSE last_assurance_at END,revision=revision+1,updated_at=now() WHERE id=a.id RETURNING * INTO a;
 IF next_state='REVOKED' THEN UPDATE standing_drill_keys SET revoked_at=coalesce(revoked_at,now()) WHERE authority_id=a.id;END IF;
 INSERT INTO standing_drill_events(authority_id,code,details) VALUES(a.id,'AUTHORITY_'||next_state,jsonb_build_object('alreadyReadPlaintextCannotBeRecalled',true,'financialObligationsUnchanged',true));
 PERFORM eb.audit(a.customer_id,'drill.standing.'||lower(next_state),a.id::text,jsonb_build_object('revision',a.revision));RETURN a;
END $$;

CREATE FUNCTION eb.create_standing_key(target uuid,token_hash text,public_prefix text,sid uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE a standing_drill_authorities;k uuid;BEGIN
 SELECT * INTO a FROM standing_drill_authorities WHERE id=target FOR UPDATE;
 IF a.id IS NULL OR NOT eb.standing_fresh_owner(a.customer_id,sid) OR a.approved_by<>eb.user_id() OR a.state<>'ACTIVE' OR a.expires_at<=now() OR NOT eb.standing_owner_live(a.id) THEN RAISE EXCEPTION 'Current customer authority required' USING ERRCODE='42501';END IF;
 SELECT id INTO k FROM standing_drill_keys WHERE authority_id=a.id AND key_hash=token_hash AND revoked_at IS NULL;IF k IS NOT NULL THEN RETURN k;END IF;
 UPDATE standing_drill_keys SET revoked_at=coalesce(revoked_at,now()) WHERE authority_id=a.id;
 INSERT INTO standing_drill_keys(authority_id,key_hash,prefix,created_by,expires_at) VALUES(a.id,token_hash,public_prefix,eb.user_id(),a.expires_at) RETURNING id INTO k;
 PERFORM eb.audit(a.customer_id,'drill.automation.key_rotated',k::text,jsonb_build_object('authorityId',a.id,'expiresAt',a.expires_at));RETURN k;END $$;
CREATE FUNCTION eb.revoke_standing_key(target uuid,sid uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE k standing_drill_keys;a standing_drill_authorities;BEGIN
 SELECT * INTO k FROM standing_drill_keys WHERE id=target;SELECT * INTO a FROM standing_drill_authorities WHERE id=k.authority_id FOR UPDATE;
 IF a.id IS NULL OR NOT eb.standing_fresh_owner(a.customer_id,sid) THEN RAISE EXCEPTION 'Customer owner required' USING ERRCODE='42501';END IF;
 UPDATE standing_drill_keys SET revoked_at=coalesce(revoked_at,now()) WHERE id=k.id;PERFORM eb.audit(a.customer_id,'drill.automation.key_revoked',k.id::text,'{}');END $$;

CREATE FUNCTION eb.tick_standing_drills() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE a standing_drill_authorities;r standing_drill_requests;s snapshots;gid uuid;jid uuid;due_count integer:=0;grant_end timestamptz;reason text;BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'Standing scheduler role required';END IF;
 FOR a IN SELECT * FROM standing_drill_authorities authority WHERE state IN('ACTIVE','PAUSED') AND(expires_at<=now() OR NOT eb.standing_owner_live(id) OR EXISTS(SELECT 1 FROM standing_drill_requests request WHERE request.authority_id=authority.id AND request.state IN('PENDING','WAITING_SNAPSHOT','WAITING_ENVELOPE','QUEUED','RUNNING'))) ORDER BY updated_at,id FOR UPDATE SKIP LOCKED LIMIT 25 LOOP
  UPDATE standing_drill_authorities SET updated_at=clock_timestamp() WHERE id=a.id;
  reason:=NULL;
  IF NOT eb.standing_owner_live(a.id) THEN reason:='APPROVING_OWNER_REVOKED';ELSIF a.expires_at<=now() THEN reason:='AUTHORITY_EXPIRED';END IF;
  IF reason IS NOT NULL THEN
   UPDATE standing_drill_authorities SET state='REVOKED',revision=revision+1,updated_at=now() WHERE id=a.id;a.state:='REVOKED';
   UPDATE standing_drill_keys SET revoked_at=coalesce(revoked_at,now()) WHERE authority_id=a.id;
   INSERT INTO standing_drill_events(authority_id,code) VALUES(a.id,reason);
   INSERT INTO security_events(actor_id,action,details) VALUES(a.approved_by,'drill.standing.invalidated',jsonb_build_object('authorityId',a.id,'reason',reason,'financialObligationsUnchanged',true));
  END IF;
  FOR r IN SELECT * FROM standing_drill_requests WHERE authority_id=a.id AND state IN('PENDING','WAITING_SNAPSHOT','WAITING_ENVELOPE','QUEUED','RUNNING') ORDER BY slot FOR UPDATE LOOP
   IF r.state='PENDING' THEN
    IF r.due_at>now() AND a.state<>'REVOKED' THEN CONTINUE;END IF;
    IF r.due_at>now() AND a.state='REVOKED' THEN
     UPDATE standing_drill_requests SET state='CANCELLED',error_code='FUTURE_AUTHORITY_REVOKED',updated_at=now() WHERE id=r.id;
     UPDATE standing_drill_authorities SET consumed_runs=consumed_runs+1 WHERE id=a.id;CONTINUE;
    END IF;
    IF r.execution_not_after<=now() OR a.state<>'ACTIVE' THEN
     UPDATE standing_drill_requests SET state='MISSED',error_code=coalesce(reason,'AUTHORITY_PAUSED_OR_SLOT_MISSED'),updated_at=now() WHERE id=r.id;
     UPDATE standing_drill_authorities SET consumed_runs=consumed_runs+1 WHERE id=a.id;
     UPDATE agreements SET recovery_status='DEGRADED',revision=revision+1 WHERE id=a.agreement_id;
     INSERT INTO standing_drill_events(authority_id,request_id,code) VALUES(a.id,r.id,'SCHEDULED_OBLIGATION_MISSED');CONTINUE;
    END IF;
    UPDATE standing_drill_authorities SET consumed_runs=consumed_runs+1,reserved_transport_bytes=reserved_transport_bytes+per_run_transport_budget WHERE id=a.id AND consumed_runs<slot_count AND reserved_transport_bytes+accounted_transport_bytes+per_run_transport_budget<=total_transport_budget;
    IF NOT FOUND THEN RAISE EXCEPTION 'Standing reservation cannot meet accepted cadence';END IF;
    UPDATE standing_drill_requests SET state='WAITING_SNAPSHOT',reserved_transport_bytes=a.per_run_transport_budget,updated_at=now() WHERE id=r.id RETURNING * INTO r;
    INSERT INTO standing_drill_events(authority_id,request_id,code,details) VALUES(a.id,r.id,'TRANSPORT_RESERVATION_HELD',jsonb_build_object('bytes',a.per_run_transport_budget::text));due_count:=due_count+1;
   END IF;
   IF a.state<>'ACTIVE' OR r.execution_not_after<=now() THEN
    UPDATE standing_drill_requests SET state='CANCEL_REQUESTED',lease_token=NULL,lease_until=NULL,error_code=coalesce(reason,'OPERATIONAL_EXECUTION_DEADLINE'),updated_at=now() WHERE id=r.id;
    IF r.grant_id IS NOT NULL THEN UPDATE drill_grants SET state='REVOKED',revoked_at=coalesce(revoked_at,now()) WHERE id=r.grant_id;END IF;
    IF r.job_id IS NOT NULL THEN UPDATE recovery_drill_jobs SET state='CANCELLED',lease_until=NULL,error_code='STANDING_AUTHORITY_EXPIRED_OR_REVOKED',updated_at=now() WHERE id=r.job_id AND state IN('WAITING_DEPENDENCY','QUEUED','RUNNING');END IF;
    UPDATE agreements SET recovery_status='DEGRADED',revision=revision+1 WHERE id=a.agreement_id;
    INSERT INTO standing_drill_events(authority_id,request_id,code) VALUES(a.id,r.id,'EXECUTION_CANCEL_REQUESTED');CONTINUE;
   END IF;
   IF r.state<>'WAITING_SNAPSHOT' THEN CONTINUE;END IF;
   SELECT * INTO s FROM snapshots WHERE agreement_id=a.agreement_id ORDER BY created_at DESC,id DESC LIMIT 1;
   IF s.id IS NULL OR s.state NOT IN('EXPORTED','VERIFIED','STALE') OR s.created_at<r.due_at-make_interval(hours=>a.cadence_hours) OR NOT eb.drill_resource_current(s.drill_resource_assessment)
    OR (SELECT jsonb_agg(v ORDER BY v) FROM jsonb_array_elements_text(s.encryption_recipient_fingerprints) v) IS DISTINCT FROM a.consent->'acceptedRecipientFingerprints'
    OR EXISTS(SELECT 1 FROM recovery_drill_jobs j WHERE j.snapshot_id=s.id AND j.state IN('WAITING_DEPENDENCY','QUEUED','RUNNING')) THEN
     UPDATE standing_drill_requests SET error_code='FRESH_ELIGIBLE_SNAPSHOT_REQUIRED',updated_at=now() WHERE id=r.id;
     UPDATE agreements SET recovery_status='DEGRADED',revision=revision+1 WHERE id=a.agreement_id AND recovery_status<>'DEGRADED';CONTINUE;
   END IF;
   grant_end:=date_trunc('second',least(r.execution_not_after,(s.drill_resource_assessment->>'snapshotExpiresAt')::timestamptz));IF grant_end<=now() THEN CONTINUE;END IF;
   BEGIN
    INSERT INTO drill_grants(snapshot_id,customer_id,created_by,terms_digest,manifest_digest,recipient_fingerprint,wrapping_key_arn,wrapping_key_fingerprint,expires_at,standing_authority_id,approval_source,transport_budget)
    VALUES(s.id,a.customer_id,a.approved_by,a.terms_digest,s.manifest_digest,a.consent->>'recipientFingerprint',a.consent->>'wrappingKeyArn',a.consent->>'wrappingKeyFingerprint',grant_end,a.id,'FINITE_STANDING_AUTHORITY',a.per_run_transport_budget) RETURNING id INTO gid;
    INSERT INTO recovery_drill_jobs(snapshot_id,requested_by,requested_grant_id,state) VALUES(s.id,a.approved_by,gid,'WAITING_DEPENDENCY') RETURNING id INTO jid;
    UPDATE standing_drill_requests SET state='WAITING_ENVELOPE',snapshot_id=s.id,grant_id=gid,job_id=jid,error_code='CUSTOMER_AUTOMATION_ENVELOPE_REQUIRED',updated_at=now() WHERE id=r.id;
    INSERT INTO outbox_events(organization_id,event_type,aggregate_id,payload) VALUES(a.customer_id,'drill.automation.requested.v1',r.id,jsonb_build_object('authorityId',a.id,'requestId',r.id));
    INSERT INTO standing_drill_events(authority_id,request_id,code,details) VALUES(a.id,r.id,'CUSTOMER_ENVELOPE_REQUESTED',jsonb_build_object('snapshotId',s.id,'manifestDigest',s.manifest_digest));
   EXCEPTION WHEN unique_violation THEN CONTINUE;END;
  END LOOP;
 END LOOP;RETURN due_count;
END $$;

CREATE FUNCTION eb.standing_key_authority(token_hash text,target uuid) RETURNS standing_drill_authorities LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE a standing_drill_authorities;BEGIN
 IF session_user<>'exitbond_app' THEN RAISE EXCEPTION 'Automation service role required';END IF;
 SELECT authority.* INTO a FROM standing_drill_keys k JOIN standing_drill_authorities authority ON authority.id=k.authority_id WHERE k.key_hash=token_hash AND authority.id=target AND k.revoked_at IS NULL AND k.expires_at>now() AND authority.state='ACTIVE' AND authority.expires_at>now() AND eb.standing_owner_live(authority.id) FOR UPDATE OF authority;
 IF a.id IS NULL THEN RAISE EXCEPTION 'Dedicated automation credential denied' USING ERRCODE='42501';END IF;
 UPDATE standing_drill_keys SET last_used_at=now() WHERE key_hash=token_hash;RETURN a;END $$;
CREATE FUNCTION eb.lease_standing_envelope(token_hash text,target uuid,request_target uuid DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE a standing_drill_authorities;r standing_drill_requests;g drill_grants;BEGIN
 a:=eb.standing_key_authority(token_hash,target);
 SELECT * INTO r FROM standing_drill_requests WHERE authority_id=a.id AND state='WAITING_ENVELOPE' AND execution_not_after>now() AND(lease_until IS NULL OR lease_until<=now()) AND(request_target IS NULL OR id=request_target) ORDER BY slot FOR UPDATE SKIP LOCKED LIMIT 1;
 IF r.id IS NULL THEN RETURN NULL;END IF;
 SELECT * INTO g FROM drill_grants WHERE id=r.grant_id;
 IF NOT eb.standing_execution_valid(a.id,r.id) OR g.state<>'DRAFT' OR g.expires_at<=now() THEN RETURN NULL;END IF;
 UPDATE standing_drill_requests SET lease_token=gen_random_uuid(),lease_until=least(now()+interval '2 minutes',g.expires_at),lease_attempt=lease_attempt+1,updated_at=now() WHERE id=r.id RETURNING * INTO r;
 INSERT INTO inbox_events(event_id,consumer) SELECT id,'standing-customer-automation' FROM outbox_events WHERE aggregate_id=r.id AND event_type='drill.automation.requested.v1' ON CONFLICT DO NOTHING;
 UPDATE outbox_events SET dispatched_at=coalesce(dispatched_at,now()),attempts=attempts+1 WHERE aggregate_id=r.id AND event_type='drill.automation.requested.v1';
 INSERT INTO standing_drill_events(authority_id,request_id,code,details) VALUES(a.id,r.id,'CUSTOMER_ENVELOPE_LEASED',jsonb_build_object('attempt',r.lease_attempt));
 RETURN jsonb_build_object('requestId',r.id,'leaseToken',r.lease_token,'leaseExpiresAt',to_char(r.lease_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'attempt',r.lease_attempt,'consent',a.consent,'consentDigest',a.consent_digest,'slot',r.slot,'dueAt',to_char(r.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'executionNotAfter',to_char(r.execution_not_after AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'resourceAssessment',(SELECT drill_resource_assessment FROM snapshots WHERE id=r.snapshot_id),'binding',jsonb_build_object('grantId',g.id,'snapshotId',g.snapshot_id,'termsDigest',g.terms_digest,'manifestDigest',g.manifest_digest,'recipientFingerprint',g.recipient_fingerprint,'expiresAt',to_char(g.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
END $$;
CREATE FUNCTION eb.submit_standing_envelope(token_hash text,target uuid,rid uuid,lease uuid,ciphertext text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE a standing_drill_authorities;r standing_drill_requests;g drill_grants;hash text;BEGIN
 a:=eb.standing_key_authority(token_hash,target);
 IF length(ciphertext)<>684 OR ciphertext !~ '^[A-Za-z0-9+/]+={0,2}$' OR octet_length(decode(ciphertext,'base64'))<>512 THEN RAISE EXCEPTION 'Standard RSA4096 ciphertext required' USING ERRCODE='23514';END IF;
 hash:=encode(digest(convert_to(ciphertext,'UTF8'),'sha256'),'hex');SELECT * INTO r FROM standing_drill_requests WHERE id=rid AND authority_id=a.id FOR UPDATE;
 IF r.id IS NULL THEN RAISE EXCEPTION 'Current authority and exact request required' USING ERRCODE='42501';END IF;
 IF r.ciphertext_digest IS NOT NULL THEN
  IF r.ciphertext_digest<>hash THEN RAISE EXCEPTION 'Envelope payload conflicts with accepted request' USING ERRCODE='23505';END IF;
  RETURN jsonb_build_object('requestId',r.id,'jobId',r.job_id,'state',r.state,'duplicate',true);
 END IF;
 IF NOT eb.standing_execution_valid(a.id,r.id) THEN RAISE EXCEPTION 'Current authority and exact request required' USING ERRCODE='42501';END IF;
 IF r.state<>'WAITING_ENVELOPE' OR r.lease_token IS DISTINCT FROM lease OR r.lease_until<=now() THEN RAISE EXCEPTION 'Customer envelope lease expired or replaced' USING ERRCODE='23514';END IF;
 SELECT * INTO g FROM drill_grants WHERE id=r.grant_id FOR UPDATE;
 IF g.state<>'DRAFT' OR g.standing_authority_id IS DISTINCT FROM a.id OR g.snapshot_id IS DISTINCT FROM r.snapshot_id OR g.expires_at<=now() THEN RAISE EXCEPTION 'Grant binding expired or changed';END IF;
 UPDATE drill_grants SET state='ACTIVE',ciphertext_base64=ciphertext,approved_by=a.approved_by,approved_at=now() WHERE id=g.id;
 UPDATE standing_drill_requests SET state='QUEUED',ciphertext_digest=hash,lease_token=NULL,lease_until=NULL,error_code=NULL,updated_at=now() WHERE id=r.id;
 UPDATE recovery_drill_jobs SET state='QUEUED',error_code=NULL,updated_at=now() WHERE id=r.job_id AND state='WAITING_DEPENDENCY' AND requested_grant_id=g.id;
 IF NOT FOUND OR NOT eb.drill_grant_valid(g.id) THEN RAISE EXCEPTION 'Accepted request lost its grant authority';END IF;
 INSERT INTO outbox_events(organization_id,event_type,aggregate_id,payload) VALUES(a.customer_id,'drill.isolated.ready.v1',r.job_id,jsonb_build_object('jobId',r.job_id,'requestId',r.id));
 INSERT INTO standing_drill_events(authority_id,request_id,code,details) VALUES(a.id,r.id,'SNAPSHOT_ENVELOPE_ACCEPTED',jsonb_build_object('grantId',g.id,'jobId',r.job_id,'approvalSource','FINITE_STANDING_AUTHORITY'));
 RETURN jsonb_build_object('requestId',r.id,'jobId',r.job_id,'state','QUEUED','duplicate',false);
END $$;

CREATE OR REPLACE FUNCTION eb.drill_grant_valid(gid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM drill_grants g JOIN snapshots s ON s.id=g.snapshot_id JOIN agreements a ON a.id=s.agreement_id JOIN memberships m ON m.organization_id=g.customer_id AND m.user_id=g.approved_by JOIN users u ON u.id=m.user_id
 WHERE g.id=gid AND g.state='ACTIVE' AND g.expires_at>now() AND m.role='customer_owner' AND m.revoked_at IS NULL AND NOT u.disabled AND a.customer_id=g.customer_id AND a.terms_digest=g.terms_digest AND a.acceptance='ACCEPTED' AND s.manifest_digest=g.manifest_digest AND s.state IN('EXPORTED','VERIFIED','STALE') AND s.encryption_recipient_fingerprints ? g.recipient_fingerprint AND eb.distinct_drill_recipients(s.encryption_recipient_fingerprints) AND a.terms->'scope'->'recipientFingerprints' ? g.recipient_fingerprint AND eb.drill_resource_current(s.drill_resource_assessment)
 AND(g.standing_authority_id IS NULL OR EXISTS(SELECT 1 FROM standing_drill_requests r WHERE r.grant_id=g.id AND r.snapshot_id=s.id AND r.authority_id=g.standing_authority_id AND eb.standing_execution_valid(r.authority_id,r.id)))) $$;

CREATE OR REPLACE FUNCTION eb.authorize_drill_broker(did uuid,task text,bytes integer) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d isolated_drill_dispatches;g drill_grants;j recovery_drill_jobs;s snapshots;c storage_connections;aid uuid;BEGIN
 IF session_user<>'exitbond_drill_broker' OR bytes NOT BETWEEN 0 AND 2097152 THEN RAISE EXCEPTION 'Broker role or bounded response budget denied';END IF;
 SELECT dg.standing_authority_id INTO aid FROM isolated_drill_dispatches dd JOIN drill_grants dg ON dg.id=dd.grant_id WHERE dd.id=did;
 IF aid IS NOT NULL THEN PERFORM id FROM standing_drill_authorities WHERE id=aid FOR UPDATE;END IF;
 SELECT * INTO d FROM isolated_drill_dispatches WHERE id=did FOR UPDATE;SELECT * INTO g FROM drill_grants WHERE id=d.grant_id;
 IF d.id IS NULL OR d.state<>'STARTED' OR d.task_arn IS DISTINCT FROM task OR NOT eb.dispatch_authorized(did) OR d.served_requests>=20000 OR d.served_bytes+bytes>g.transport_budget THEN RAISE EXCEPTION 'Drill capability denied';END IF;
 SELECT * INTO j FROM recovery_drill_jobs WHERE id=d.job_id;SELECT * INTO s FROM snapshots WHERE id=j.snapshot_id;
 SELECT sc.* INTO c FROM storage_connections sc JOIN agreement_connections ac ON ac.storage_id=sc.id WHERE ac.agreement_id=s.agreement_id;
 IF c.id IS NULL OR c.kind<>'AWS_S3' OR c.state<>'HEALTHY' OR c.organization_id<>g.customer_id OR NOT eb.drill_resource_valid(s.drill_resource_assessment) THEN RAISE EXCEPTION 'Authorized admitted customer storage unavailable';END IF;
 UPDATE isolated_drill_dispatches SET served_bytes=served_bytes+bytes,served_requests=served_requests+1 WHERE id=did;
 RETURN jsonb_build_object('dispatchId',d.id,'jobId',d.job_id,'taskArn',d.task_arn,'configuration',d.configuration,'grantId',g.id,'snapshotId',s.id,'agreementId',s.agreement_id,'termsDigest',g.terms_digest,'manifestDigest',g.manifest_digest,'recipientFingerprint',g.recipient_fingerprint,'expiresAt',g.expires_at,'wrappingKeyArn',g.wrapping_key_arn,'wrappingKeyFingerprint',g.wrapping_key_fingerprint,'ciphertextBase64',g.ciphertext_base64,'storageKey',s.storage_key,'publicationId',s.job_id,'objectCount',s.object_count,'storageConfiguration',c.configuration,'resourceAssessment',s.drill_resource_assessment);
END $$;
CREATE OR REPLACE FUNCTION eb.complete_isolated_drill(did uuid,task text,signed jsonb,passed boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d isolated_drill_dispatches;g drill_grants;j recovery_drill_jobs;s snapshots;aid uuid;BEGIN
 IF session_user<>'exitbond_drill_broker' OR octet_length(signed::text)>1048576 THEN RAISE EXCEPTION 'Broker role and bounded report required';END IF;
 SELECT dg.standing_authority_id INTO aid FROM isolated_drill_dispatches dd JOIN drill_grants dg ON dg.id=dd.grant_id WHERE dd.id=did;
 IF aid IS NOT NULL THEN PERFORM id FROM standing_drill_authorities WHERE id=aid FOR UPDATE;END IF;
 SELECT * INTO d FROM isolated_drill_dispatches WHERE id=did FOR UPDATE;IF d.id IS NULL THEN RETURN false;END IF;
 SELECT * INTO g FROM drill_grants WHERE id=d.grant_id FOR SHARE;SELECT * INTO j FROM recovery_drill_jobs WHERE id=d.job_id FOR UPDATE;SELECT * INTO s FROM snapshots WHERE id=j.snapshot_id FOR SHARE;
 IF d.state<>'STARTED' OR d.task_arn IS DISTINCT FROM task OR j.state<>'RUNNING' OR NOT eb.dispatch_authorized(did) THEN RETURN false;END IF;
 IF signed->'report'->>'manifestDigest' IS DISTINCT FROM s.manifest_digest OR(signed->'report'->>'expiresAt')::timestamptz<=now() OR passed IS DISTINCT FROM(signed->'report'->>'result' IN('PASSED','PASSED_WITH_WARNINGS')) THEN RAISE EXCEPTION 'Signed report binding mismatch';END IF;
 UPDATE isolated_drill_dispatches SET state=CASE WHEN passed THEN 'SUCCEEDED' ELSE 'FAILED' END,terminal_confirmed=true,lease_until=NULL,updated_at=now() WHERE id=did;
 UPDATE recovery_drill_jobs SET state=CASE WHEN passed THEN 'SUCCEEDED' ELSE 'FAILED' END,signed_report=signed,error_code=CASE WHEN passed THEN NULL ELSE 'DRILL_FAILED' END,lease_until=NULL,updated_at=now() WHERE id=j.id;
 UPDATE snapshots SET state=CASE WHEN passed THEN 'VERIFIED' ELSE 'FAILED' END,report=signed WHERE id=s.id AND state<>'DELETED';
 UPDATE agreements SET recovery_status=CASE WHEN passed THEN 'HEALTHY' ELSE 'DEGRADED' END,revision=revision+1 WHERE id=s.agreement_id AND(NOT passed OR(NOT EXISTS(SELECT 1 FROM snapshots n WHERE n.agreement_id=s.agreement_id AND n.created_at>s.created_at) AND NOT EXISTS(SELECT 1 FROM recovery_jobs f WHERE f.agreement_id=s.agreement_id AND f.state IN('FAILED','BLOCKED') AND f.created_at>s.created_at)));
 INSERT INTO isolated_drill_events(dispatch_id,state,event_code) VALUES(did,CASE WHEN passed THEN 'SUCCEEDED' ELSE 'FAILED' END,'MANAGED_SIGNED_REPORT_RECORDED');
 PERFORM set_config('exitbond.user_id',g.approved_by::text,true);PERFORM eb.audit(g.customer_id,'drill.isolated.completed',d.job_id::text,jsonb_build_object('dispatchId',did,'snapshotId',s.id,'result',signed->'report'->>'result','isolationEvidenceExternal',true));RETURN true;
END $$;
CREATE FUNCTION eb.confirm_drill_task_terminal(did uuid,task text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE d isolated_drill_dispatches;BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'Dispatcher reconciliation required';END IF;
 SELECT * INTO d FROM isolated_drill_dispatches WHERE id=did FOR UPDATE;
 IF d.id IS NULL OR task IS NULL OR(d.task_arn IS NOT NULL AND d.task_arn<>task) OR d.first_submitted_at IS NULL
 OR task !~ ('^arn:aws:ecs:'||(d.configuration->>'region')||':'||(d.configuration->>'accountId')||':task/'||split_part(d.configuration->>'clusterArn','/',2)||'/[a-f0-9]{32}$') THEN RETURN false;END IF;
 UPDATE isolated_drill_dispatches SET task_arn=coalesce(task_arn,task),terminal_confirmed=true,updated_at=now() WHERE id=d.id;
 INSERT INTO isolated_drill_events(dispatch_id,state,event_code) VALUES(d.id,d.state,'EXACT_TASK_STOPPED_CONFIRMED');RETURN true;END $$;
CREATE FUNCTION eb.standing_uncertain_dispatches() RETURNS SETOF isolated_drill_dispatches LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'Dispatcher role required';END IF;
 RETURN QUERY SELECT d.* FROM isolated_drill_dispatches d JOIN drill_grants g ON g.id=d.grant_id JOIN standing_drill_requests r ON r.grant_id=g.id WHERE g.standing_authority_id IS NOT NULL AND r.reserved_transport_bytes>0 AND NOT d.terminal_confirmed AND d.first_submitted_at IS NOT NULL AND d.state IN('BLOCKED','CANCELLED','FAILED') ORDER BY d.updated_at LIMIT 10;END $$;
CREATE FUNCTION eb.reconcile_standing_drills() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE a standing_drill_authorities;r standing_drill_requests;d isolated_drill_dispatches;spent bigint;terminal text;done integer:=0;BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'Standing reconciliation role required';END IF;
 FOR a IN SELECT * FROM standing_drill_authorities WHERE reserved_transport_bytes>0 ORDER BY updated_at,id FOR UPDATE SKIP LOCKED LIMIT 25 LOOP
  UPDATE standing_drill_authorities SET updated_at=clock_timestamp() WHERE id=a.id;
  FOR r IN SELECT * FROM standing_drill_requests WHERE authority_id=a.id AND reserved_transport_bytes>0 ORDER BY slot FOR UPDATE LOOP
   SELECT * INTO d FROM isolated_drill_dispatches WHERE grant_id=r.grant_id FOR SHARE;spent:=0;terminal:=NULL;
   IF d.id IS NULL THEN
    IF r.state='CANCEL_REQUESTED' OR r.execution_not_after<=now() OR a.state<>'ACTIVE' OR NOT eb.standing_owner_live(a.id) THEN terminal:=CASE WHEN r.execution_not_after<=now() THEN 'MISSED' ELSE 'CANCELLED' END;END IF;
   ELSIF d.terminal_confirmed OR(d.state='FAILED' AND d.error_code='ECS_PLACEMENT_FAILURE') OR(d.first_submitted_at IS NULL AND d.state IN('BLOCKED','CANCELLED')) THEN
    spent:=d.served_bytes;terminal:=CASE WHEN d.state='SUCCEEDED' THEN 'SUCCEEDED' WHEN d.state='CANCELLED' THEN 'CANCELLED' ELSE 'FAILED' END;
   ELSIF d.state='STARTED' AND r.state='QUEUED' THEN
    UPDATE standing_drill_requests SET state='RUNNING',updated_at=now() WHERE id=r.id;
   ELSIF d.state IN('UNKNOWN','BLOCKED','CANCELLED','FAILED') AND r.error_code IS DISTINCT FROM 'UNKNOWN_LAUNCH_RESERVATION_HELD' THEN
    UPDATE standing_drill_requests SET error_code='UNKNOWN_LAUNCH_RESERVATION_HELD',updated_at=now() WHERE id=r.id;
    INSERT INTO standing_drill_events(authority_id,request_id,code) VALUES(a.id,r.id,'UNKNOWN_LAUNCH_RESERVATION_HELD');
   END IF;
   IF terminal IS NOT NULL THEN
    IF spent>r.reserved_transport_bytes THEN RAISE EXCEPTION 'Transport accounting exceeded its reserved authority';END IF;
    UPDATE standing_drill_authorities SET reserved_transport_bytes=reserved_transport_bytes-r.reserved_transport_bytes,accounted_transport_bytes=accounted_transport_bytes+spent,updated_at=now() WHERE id=a.id;
    UPDATE standing_drill_requests SET state=terminal,reserved_transport_bytes=0,accounted_transport_bytes=spent,lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=r.id;
    IF terminal<>'SUCCEEDED' THEN UPDATE agreements SET recovery_status='DEGRADED',revision=revision+1 WHERE id=a.agreement_id;END IF;
    INSERT INTO standing_drill_events(authority_id,request_id,code,details) VALUES(a.id,r.id,'TRANSPORT_RESERVATION_SETTLED',jsonb_build_object('outcome',terminal,'chargedBytes',spent::text,'runSlotNeverRefunded',true));done:=done+1;
   END IF;
  END LOOP;
 END LOOP;RETURN done;
END $$;

-- Do not permit a per-snapshot route to approve a finite-schedule grant outside its leased request.
CREATE OR REPLACE FUNCTION eb.approve_drill_grant(gid uuid,ciphertext text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE g drill_grants;BEGIN
 SELECT * INTO g FROM drill_grants WHERE id=gid FOR UPDATE;
 IF g.id IS NULL OR g.standing_authority_id IS NOT NULL OR eb.role(g.customer_id) IS DISTINCT FROM 'customer_owner' OR g.state<>'DRAFT' OR g.expires_at<=now() OR length(ciphertext)<>684 OR octet_length(decode(ciphertext,'base64'))<>512 THEN RAISE EXCEPTION 'Per-snapshot drill approval denied' USING ERRCODE='23514';END IF;
 UPDATE drill_grants SET state='ACTIVE',ciphertext_base64=ciphertext,approved_by=eb.user_id(),approved_at=now() WHERE id=gid;
 IF NOT eb.drill_grant_valid(gid) THEN RAISE EXCEPTION 'Drill snapshot, resource profile, terms or recipient changed' USING ERRCODE='23514';END IF;
 PERFORM eb.audit(g.customer_id,'drill.grant.approved',gid::text,jsonb_build_object('snapshotId',g.snapshot_id,'independentCustomerKeyNotSupplied',true));END $$;

REVOKE ALL ON FUNCTION eb.drill_resource_valid(jsonb),eb.drill_canonical_json(jsonb),eb.standing_fresh_owner(uuid,uuid),eb.preserve_standing_consent(),eb.standing_owner_live(uuid),eb.standing_execution_valid(uuid,uuid),eb.create_standing_authority(text,text,uuid),eb.change_standing_authority(uuid,text,integer,uuid),eb.create_standing_key(uuid,text,text,uuid),eb.revoke_standing_key(uuid,uuid),eb.tick_standing_drills(),eb.standing_key_authority(text,uuid),eb.lease_standing_envelope(text,uuid,uuid),eb.submit_standing_envelope(text,uuid,uuid,uuid,text),eb.confirm_drill_task_terminal(uuid,text),eb.standing_uncertain_dispatches(),eb.reconcile_standing_drills() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.create_standing_authority(text,text,uuid),eb.change_standing_authority(uuid,text,integer,uuid),eb.create_standing_key(uuid,text,text,uuid),eb.revoke_standing_key(uuid,uuid),eb.lease_standing_envelope(text,uuid,uuid),eb.submit_standing_envelope(text,uuid,uuid,uuid,text) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.tick_standing_drills(),eb.confirm_drill_task_terminal(uuid,text),eb.standing_uncertain_dispatches(),eb.reconcile_standing_drills() TO exitbond_worker;

-- Every producer reserves a snapshot while waiting for its customer envelope.
DO $$ BEGIN IF EXISTS(SELECT 1 FROM recovery_drill_jobs WHERE state IN('WAITING_DEPENDENCY','QUEUED','RUNNING') GROUP BY snapshot_id HAVING count(*)>1) THEN RAISE EXCEPTION 'Existing duplicate active drill work requires reviewed reconciliation, never automatic deletion';END IF;END $$;
DROP INDEX one_active_drill;
CREATE UNIQUE INDEX one_active_drill ON recovery_drill_jobs(snapshot_id) WHERE state IN('WAITING_DEPENDENCY','QUEUED','RUNNING');

CREATE OR REPLACE FUNCTION eb.prepare_isolated_drill(did uuid,jid uuid,gid uuid,config jsonb,request_json text,request_hash text,token uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE j recovery_drill_jobs;g drill_grants;authority uuid;BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'Dispatcher role required';END IF;
 SELECT standing_authority_id INTO authority FROM drill_grants WHERE id=gid;
 IF authority IS NOT NULL THEN PERFORM id FROM standing_drill_authorities WHERE id=authority FOR UPDATE;END IF;
 SELECT * INTO g FROM drill_grants WHERE id=gid FOR UPDATE;SELECT * INTO j FROM recovery_drill_jobs WHERE id=jid FOR UPDATE;
 IF j.id IS NULL OR j.state<>'QUEUED' OR j.requested_grant_id IS DISTINCT FROM gid OR g.snapshot_id<>j.snapshot_id OR NOT eb.drill_grant_valid(gid) OR NOT eb.recovery_operator((SELECT agreement_id FROM snapshots WHERE id=j.snapshot_id),j.requested_by) THEN RETURN false;END IF;
 IF(request_json::jsonb->>'clientToken') IS DISTINCT FROM token::text OR(request_json::jsonb->>'startedBy') IS DISTINCT FROM did::text THEN RAISE EXCEPTION 'Dispatch request binding mismatch';END IF;
 INSERT INTO isolated_drill_dispatches(id,job_id,grant_id,configuration,request_text,request_digest,client_token) VALUES(did,jid,gid,config,request_json,request_hash,token) ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RETURN false;END IF;
 UPDATE recovery_drill_jobs SET state='RUNNING',attempts=attempts+1,lease_until=g.expires_at,updated_at=now() WHERE id=jid;
 INSERT INTO inbox_events(event_id,consumer) SELECT id,'standing-isolated-dispatcher' FROM outbox_events WHERE aggregate_id=jid AND event_type='drill.isolated.ready.v1' ON CONFLICT DO NOTHING;
 UPDATE outbox_events SET dispatched_at=coalesce(dispatched_at,now()),attempts=attempts+1 WHERE aggregate_id=jid AND event_type='drill.isolated.ready.v1';
 INSERT INTO isolated_drill_events(dispatch_id,state,event_code) VALUES(did,'PREPARED','REQUEST_DURABLY_PREPARED');RETURN true;END $$;

CREATE OR REPLACE FUNCTION eb.schedule_recovery_work() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE s recovery_schedules; a agreements; job uuid; snapshot uuid; count_jobs integer:=0; prior_actor text:=current_setting('exitbond.user_id',true); hours integer; periods integer; org uuid;
BEGIN
 FOR s IN SELECT * FROM recovery_schedules WHERE state='ACTIVE' AND dispatch_not_before<=now() AND (next_export_at<=now() OR next_test_at<=now()) ORDER BY least(next_export_at,next_test_at) FOR UPDATE SKIP LOCKED LIMIT 25 LOOP
  UPDATE recovery_schedules SET dispatch_not_before=now()+interval '1 minute' WHERE agreement_id=s.agreement_id;
  SELECT * INTO a FROM agreements WHERE id=s.agreement_id;
  IF NOT eb.recovery_operator(a.id,s.requested_by) THEN UPDATE recovery_schedules SET state='BLOCKED',error_code='REQUESTER_AUTHORITY_REVOKED',updated_at=now(),revision=revision+1 WHERE agreement_id=a.id; CONTINUE; END IF;
  PERFORM set_config('exitbond.user_id',s.requested_by::text,true);
  org:=CASE WHEN eb.member(a.customer_id) THEN a.customer_id ELSE a.vendor_id END;
  IF a.acceptance<>'ACCEPTED' THEN UPDATE recovery_schedules SET state='BLOCKED',error_code='ACCEPTED_TERMS_REQUIRED',updated_at=now() WHERE agreement_id=a.id; CONTINUE; END IF;
  IF s.next_export_at<=now() THEN
   INSERT INTO recovery_jobs(agreement_id,requested_by) VALUES(a.id,s.requested_by) ON CONFLICT DO NOTHING RETURNING id INTO job;
   IF job IS NOT NULL THEN
    INSERT INTO outbox_events(organization_id,event_type,aggregate_id,payload) VALUES(org,'recovery.requested.v1',job,jsonb_build_object('jobId',job,'agreementId',a.id,'scheduledAt',s.next_export_at));
    hours:=(a.terms->>'exportScheduleHours')::integer;
    IF hours NOT BETWEEN 1 AND 720 THEN RAISE EXCEPTION 'Invalid agreed export schedule'; END IF;
    periods:=floor(extract(epoch FROM now()-s.next_export_at)/(hours*3600))::integer+1;
    UPDATE recovery_schedules SET next_export_at=s.next_export_at+make_interval(hours=>hours*periods),missed_exports=missed_exports+greatest(0,periods-1),updated_at=now() WHERE agreement_id=a.id;
    PERFORM eb.audit(org,'recovery.scheduled',job::text,jsonb_build_object('agreementId',a.id,'missedIntervals',greatest(0,periods-1)));
    count_jobs:=count_jobs+1;
   END IF;
  END IF;
    IF s.drill_mode='STANDING' AND s.next_test_at<=now() AND NOT EXISTS(SELECT 1 FROM standing_drill_authorities authority WHERE authority.agreement_id=a.id AND authority.state='ACTIVE' AND authority.expires_at>now() AND eb.standing_owner_live(authority.id)) THEN
     UPDATE recovery_schedules SET error_code='CURRENT_STANDING_TEST_AUTHORITY_REQUIRED',updated_at=now() WHERE agreement_id=a.id AND error_code IS DISTINCT FROM 'CURRENT_STANDING_TEST_AUTHORITY_REQUIRED';
     UPDATE agreements SET recovery_status='DEGRADED',revision=revision+1 WHERE id=a.id AND recovery_status<>'DEGRADED';
    END IF;
    IF s.drill_mode='LEGACY' AND s.next_test_at<=now() THEN
   SELECT id INTO snapshot FROM snapshots WHERE agreement_id=a.id AND state IN('EXPORTED','VERIFIED','STALE') ORDER BY created_at DESC,id DESC LIMIT 1;
   IF snapshot IS NOT NULL THEN
    INSERT INTO recovery_drill_jobs(snapshot_id,requested_by) VALUES(snapshot,s.requested_by) ON CONFLICT DO NOTHING RETURNING id INTO job;
    IF job IS NOT NULL THEN
     hours:=(a.terms->>'testScheduleHours')::integer;
     IF hours NOT BETWEEN 1 AND 2160 THEN RAISE EXCEPTION 'Invalid agreed test schedule'; END IF;
     periods:=floor(extract(epoch FROM now()-s.next_test_at)/(hours*3600))::integer+1;
     UPDATE recovery_schedules SET next_test_at=s.next_test_at+make_interval(hours=>hours*periods),updated_at=now() WHERE agreement_id=a.id;
     PERFORM eb.audit(org,'recovery.drill.scheduled',job::text,jsonb_build_object('snapshotId',snapshot));
     count_jobs:=count_jobs+1;
    END IF;
   END IF;
  END IF;
 END LOOP;
 PERFORM set_config('exitbond.user_id',coalesce(prior_actor,''),true);
 RETURN count_jobs;
END $$;
CREATE OR REPLACE FUNCTION eb.isolated_drill_candidates() RETURNS TABLE(job_id uuid,grant_id uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'Dispatcher role required';END IF;
 WITH blocked AS(UPDATE recovery_drill_jobs j SET state='BLOCKED',error_code='ISOLATED_RESOURCE_PROFILE_UNAVAILABLE',updated_at=now() FROM snapshots s WHERE s.id=j.snapshot_id AND j.state='QUEUED' AND j.requested_grant_id IS NOT NULL AND NOT eb.drill_resource_current(s.drill_resource_assessment) RETURNING s.agreement_id)
 UPDATE agreements SET recovery_status='DEGRADED',revision=revision+1 WHERE id IN(SELECT agreement_id FROM blocked);
 RETURN QUERY SELECT j.id,g.id FROM recovery_drill_jobs j JOIN drill_grants g ON g.id=j.requested_grant_id AND g.snapshot_id=j.snapshot_id WHERE j.state='QUEUED' AND eb.drill_grant_valid(g.id) AND NOT EXISTS(SELECT 1 FROM isolated_drill_dispatches d WHERE d.job_id=j.id OR d.grant_id=g.id) AND eb.recovery_operator((SELECT s.agreement_id FROM snapshots s WHERE s.id=j.snapshot_id),j.requested_by) ORDER BY j.created_at LIMIT 10;END $$;
REVOKE ALL ON FUNCTION eb.drill_resource_current(jsonb) FROM PUBLIC;
-- DRAFT: executable application tests and rollback preflight still required. No active migration yet.

-- Forward correction of retained candidate c92bb67c... after actual scheduler test23514.
-- The envelope-wait state is durable accepted work, never a generic consumer success.
ALTER TABLE recovery_drill_jobs DROP CONSTRAINT recovery_drill_jobs_state_check;
ALTER TABLE recovery_drill_jobs ADD CONSTRAINT recovery_drill_jobs_state_check
 CHECK(state IN('QUEUED','WAITING_DEPENDENCY','RUNNING','SUCCEEDED','FAILED','BLOCKED','CANCELLED'));

-- Forward-only correction to the retained 034 candidate; no physical deletion or privilege changes.
CREATE OR REPLACE FUNCTION eb.tombstone_snapshot(target uuid,reason_value text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE s snapshots; a agreements; retention snapshot_retention; agreement_id_value uuid;
BEGIN
 -- Match standing consent's agreement-before-snapshot lock order and re-read the snapshot under lock.
 SELECT agreement_id INTO agreement_id_value FROM snapshots WHERE id=target;
 SELECT * INTO a FROM agreements WHERE id=agreement_id_value FOR UPDATE;
 SELECT * INTO s FROM snapshots WHERE id=target AND agreement_id=a.id FOR UPDATE;
 IF s.id IS NULL OR eb.role(a.customer_id) IS DISTINCT FROM 'customer_owner' THEN RAISE EXCEPTION 'Customer owner authority required'; END IF;
 IF s.state='DELETED' THEN RETURN; END IF;
 SELECT * INTO retention FROM snapshot_retention WHERE snapshot_id=target FOR UPDATE;
 IF retention.snapshot_id IS NULL OR now()<=retention.retain_until OR now()<=a.notice_deadline OR (retention.immutable_until IS NOT NULL AND now()<=retention.immutable_until) OR length(reason_value) NOT BETWEEN 20 AND 1000 THEN RAISE EXCEPTION 'Retention or immutable period has not elapsed'; END IF;
 IF EXISTS(SELECT 1 FROM snapshot_holds WHERE snapshot_id=target AND released_at IS NULL)
 OR EXISTS(SELECT 1 FROM snapshot_references WHERE snapshot_id=target AND released_at IS NULL)
 OR EXISTS(SELECT 1 FROM recovery_drill_jobs WHERE snapshot_id=target AND state IN('WAITING_DEPENDENCY','QUEUED','RUNNING'))
 OR EXISTS(SELECT 1 FROM drill_grants WHERE snapshot_id=target AND state IN('DRAFT','ACTIVE') AND expires_at>now())
 OR EXISTS(SELECT 1 FROM standing_drill_requests WHERE snapshot_id=target AND reserved_transport_bytes>0)
 OR EXISTS(SELECT 1 FROM isolated_drill_dispatches d JOIN drill_grants g ON g.id=d.grant_id WHERE g.snapshot_id=target AND(
   d.state IN('PREPARED','SUBMITTING','UNKNOWN','STARTED') OR(d.first_submitted_at IS NOT NULL AND NOT d.terminal_confirmed AND NOT(d.state='FAILED' AND d.error_code='ECS_PLACEMENT_FAILURE'))))
 THEN RAISE EXCEPTION 'Snapshot has active holds or references'; END IF;
 IF EXISTS(SELECT 1 FROM claims WHERE agreement_id=a.id AND state<>'WITHDRAWN') OR EXISTS(SELECT 1 FROM migration_requests m JOIN claims c ON c.id=m.claim_id WHERE c.agreement_id=a.id AND m.state NOT IN('PAID','CANCELLED')) OR a.finalized_allocation>0 OR a.financial_status<>'UNFUNDED' OR EXISTS(SELECT 1 FROM escrow_bindings WHERE agreement_id=a.id) THEN RAISE EXCEPTION 'Financial or claim clearance required; indexed zero alone is insufficient'; END IF;
 IF target=(SELECT snap.id FROM snapshots snap WHERE snap.agreement_id=a.id AND snap.state<>'DELETED' AND (snap.state='VERIFIED' OR EXISTS(SELECT 1 FROM recovery_drill_jobs d WHERE d.snapshot_id=snap.id AND d.state='SUCCEEDED')) ORDER BY snap.created_at DESC,snap.id DESC LIMIT 1) THEN RAISE EXCEPTION 'Last verified snapshot is protected'; END IF;
 INSERT INTO snapshot_tombstones(snapshot_id,manifest_digest,storage_key,actor_id,reason) VALUES(target,s.manifest_digest,s.storage_key,eb.user_id(),reason_value);
 UPDATE snapshots SET state='DELETED' WHERE id=target;
 PERFORM eb.audit(a.customer_id,'snapshot.tombstoned',target::text,jsonb_build_object('manifestDigest',s.manifest_digest,'physicalState','CUSTOMER_OBJECTS_RETAINED'));
END $$;

