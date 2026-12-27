CREATE FUNCTION eb.recovery_operator(agreement uuid,actor uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM agreements a JOIN memberships m ON m.organization_id IN(a.vendor_id,a.customer_id) JOIN users u ON u.id=m.user_id WHERE a.id=agreement AND m.user_id=actor AND m.revoked_at IS NULL AND NOT u.disabled AND m.role IN('vendor_owner','vendor_admin','vendor_operator','customer_owner')) $$;
CREATE TABLE recovery_schedules(agreement_id uuid PRIMARY KEY REFERENCES agreements(id),requested_by uuid NOT NULL REFERENCES users(id),state text NOT NULL CHECK(state IN('ACTIVE','PAUSED','BLOCKED')),next_export_at timestamptz NOT NULL,next_test_at timestamptz NOT NULL,missed_exports integer NOT NULL DEFAULT 0 CHECK(missed_exports>=0),error_code text,revision integer NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE recovery_drill_jobs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),snapshot_id uuid NOT NULL REFERENCES snapshots(id),requested_by uuid NOT NULL REFERENCES users(id),state text NOT NULL DEFAULT 'QUEUED' CHECK(state IN('QUEUED','RUNNING','SUCCEEDED','FAILED','BLOCKED','CANCELLED')),attempts integer NOT NULL DEFAULT 0,lease_until timestamptz,error_code text,signed_report jsonb,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX one_active_drill ON recovery_drill_jobs(snapshot_id) WHERE state IN('QUEUED','RUNNING');
CREATE INDEX pending_drills ON recovery_drill_jobs(created_at) WHERE state IN('QUEUED','RUNNING');
ALTER TABLE recovery_schedules ADD COLUMN dispatch_not_before timestamptz NOT NULL DEFAULT now();
ALTER TABLE recovery_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery_drill_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY recovery_schedules_access ON recovery_schedules USING(eb.agreement_access(agreement_id)) WITH CHECK(eb.recovery_operator(agreement_id,eb.user_id()));
CREATE POLICY recovery_drills_access ON recovery_drill_jobs USING(EXISTS(SELECT 1 FROM snapshots s WHERE s.id=snapshot_id AND eb.agreement_access(s.agreement_id))) WITH CHECK(EXISTS(SELECT 1 FROM snapshots s WHERE s.id=snapshot_id AND eb.recovery_operator(s.agreement_id,eb.user_id())));
GRANT SELECT ON recovery_schedules,recovery_drill_jobs TO exitbond_app,exitbond_worker;
GRANT INSERT ON recovery_drill_jobs TO exitbond_app;
GRANT UPDATE(state,attempts,lease_until,error_code,signed_report,updated_at) ON recovery_drill_jobs TO exitbond_worker;

CREATE FUNCTION eb.configure_recovery_schedule(target uuid,enabled boolean,expected_revision integer) RETURNS recovery_schedules LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE a agreements; s recovery_schedules; actor_org uuid;
BEGIN
 SELECT * INTO a FROM agreements WHERE id=target FOR UPDATE;
 IF a.id IS NULL OR NOT eb.recovery_operator(target,eb.user_id()) THEN RAISE EXCEPTION 'Recovery authority required'; END IF;
 IF a.acceptance<>'ACCEPTED' THEN RAISE EXCEPTION 'Accepted terms required'; END IF;
 SELECT * INTO s FROM recovery_schedules WHERE agreement_id=target FOR UPDATE;
 IF (s.agreement_id IS NULL AND expected_revision<>0) OR (s.agreement_id IS NOT NULL AND expected_revision<>s.revision) THEN RAISE EXCEPTION 'Schedule revision conflict'; END IF;
 INSERT INTO recovery_schedules(agreement_id,requested_by,state,next_export_at,next_test_at) VALUES(target,eb.user_id(),CASE WHEN enabled THEN 'ACTIVE' ELSE 'PAUSED' END,now(),now()) ON CONFLICT(agreement_id) DO UPDATE SET requested_by=eb.user_id(),state=excluded.state,error_code=NULL,revision=recovery_schedules.revision+1,updated_at=now() RETURNING * INTO s;
 actor_org:=CASE WHEN eb.member(a.customer_id) THEN a.customer_id ELSE a.vendor_id END;
 PERFORM eb.audit(actor_org,'recovery.schedule.changed',target::text,jsonb_build_object('state',s.state,'revision',s.revision,'obligationsUnaffected',true));
 IF NOT enabled THEN UPDATE agreements SET recovery_status='DEGRADED',revision=revision+1 WHERE id=target; END IF;
 RETURN s;
END $$;

CREATE FUNCTION eb.cancel_recovery_work(target uuid,drill boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE agreement uuid; a agreements; changed integer; actor_org uuid;
BEGIN
 IF drill THEN SELECT s.agreement_id INTO agreement FROM recovery_drill_jobs j JOIN snapshots s ON s.id=j.snapshot_id WHERE j.id=target FOR UPDATE OF j;
 ELSE SELECT agreement_id INTO agreement FROM recovery_jobs WHERE id=target FOR UPDATE; END IF;
 IF agreement IS NULL OR NOT eb.recovery_operator(agreement,eb.user_id()) THEN RAISE EXCEPTION 'Recovery authority required'; END IF;
 IF drill THEN UPDATE recovery_drill_jobs SET state='CANCELLED',lease_until=NULL,error_code='CANCELLED_BY_AUTHORIZED_USER',updated_at=now() WHERE id=target AND state IN('QUEUED','RUNNING');
 ELSE UPDATE recovery_jobs SET state='CANCELLED',lease_until=NULL,error_code='CANCELLED_BY_AUTHORIZED_USER',updated_at=now() WHERE id=target AND state IN('QUEUED','RUNNING'); END IF;
 GET DIAGNOSTICS changed=ROW_COUNT;
 SELECT * INTO a FROM agreements WHERE id=agreement;
 actor_org:=CASE WHEN eb.member(a.customer_id) THEN a.customer_id ELSE a.vendor_id END;
 IF changed=1 THEN PERFORM eb.audit(actor_org,'recovery.work.cancelled',target::text,jsonb_build_object('drill',drill,'obligationsUnaffected',true)); END IF;
 RETURN changed=1;
END $$;

CREATE FUNCTION eb.schedule_recovery_work() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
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
  IF s.next_test_at<=now() THEN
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

CREATE FUNCTION eb.pending_recovery_drills() RETURNS TABLE(id uuid,requested_by uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 UPDATE recovery_drill_jobs j SET state='CANCELLED',error_code='REQUESTER_AUTHORITY_REVOKED',lease_until=NULL,updated_at=now() FROM snapshots s WHERE s.id=j.snapshot_id AND j.state IN('QUEUED','RUNNING') AND NOT eb.recovery_operator(s.agreement_id,j.requested_by);
 UPDATE recovery_drill_jobs j SET state=CASE WHEN attempts>=3 THEN 'FAILED' ELSE 'QUEUED' END,error_code='WORKER_LEASE_EXPIRED',lease_until=NULL,updated_at=now() WHERE j.state='RUNNING' AND j.lease_until<now();
 RETURN QUERY SELECT j.id,j.requested_by FROM recovery_drill_jobs j WHERE j.state='QUEUED' ORDER BY j.created_at LIMIT 10;
END $$;
REVOKE ALL ON FUNCTION eb.recovery_operator(uuid,uuid),eb.configure_recovery_schedule(uuid,boolean,integer),eb.cancel_recovery_work(uuid,boolean),eb.schedule_recovery_work(),eb.pending_recovery_drills() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.recovery_operator(uuid,uuid),eb.configure_recovery_schedule(uuid,boolean,integer),eb.cancel_recovery_work(uuid,boolean) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.recovery_operator(uuid,uuid),eb.schedule_recovery_work(),eb.pending_recovery_drills() TO exitbond_worker;
