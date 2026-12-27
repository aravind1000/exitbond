CREATE FUNCTION eb.claim_storage_inspection(target uuid) RETURNS TABLE(id uuid,lease_token uuid,kind text,subject text,version_id text,configuration jsonb) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE picked storage_inspections;connection_row storage_connections;BEGIN
 IF session_user<>'exitbond_storage_restore' THEN RAISE EXCEPTION 'Restore identity required';END IF;
 INSERT INTO storage_inspection_attempts(inspection_id,attempt,outcome,error_code) SELECT q.id,q.attempts,'LEASE_EXPIRED','LEASE_EXPIRED' FROM storage_inspections q WHERE q.state='RUNNING' AND q.lease_until<=now() ON CONFLICT DO NOTHING;
 UPDATE storage_inspections q SET state=CASE WHEN q.attempts>=3 THEN 'FAILED' ELSE 'PENDING' END,lease_token=NULL,lease_until=NULL,error_code='LEASE_EXPIRED' WHERE q.state='RUNNING' AND q.lease_until<=now();
 UPDATE storage_inspections q SET state='CANCELLED',error_code='AUTHORITY_OR_CONNECTION_CHANGED',lease_token=NULL,lease_until=NULL WHERE q.state IN('PENDING','RUNNING') AND NOT EXISTS(
  SELECT 1 FROM recovery_jobs j JOIN storage_connections sc ON sc.id=q.connection_id JOIN agreement_connections ac ON ac.agreement_id=j.agreement_id AND ac.storage_id=sc.id
  WHERE j.id=q.job_id AND j.state IN('RUNNING','WAITING_DEPENDENCY') AND eb.recovery_operator(j.agreement_id,j.requested_by) AND sc.state='HEALTHY' AND sc.revision=q.connection_revision);
 SELECT * INTO picked FROM storage_inspections q WHERE q.state='PENDING' AND(target IS NULL OR q.id=target) AND EXISTS(
  SELECT 1 FROM recovery_jobs j JOIN storage_connections sc ON sc.id=q.connection_id JOIN agreement_connections ac ON ac.agreement_id=j.agreement_id AND ac.storage_id=sc.id
  WHERE j.id=q.job_id AND j.state IN('RUNNING','WAITING_DEPENDENCY') AND eb.recovery_operator(j.agreement_id,j.requested_by) AND sc.state='HEALTHY' AND sc.revision=q.connection_revision)
 ORDER BY q.created_at,q.id FOR UPDATE SKIP LOCKED LIMIT 1;
 IF picked.id IS NULL THEN RETURN;END IF;
 SELECT * INTO connection_row FROM storage_connections WHERE storage_connections.id=picked.connection_id;
 UPDATE storage_inspections q SET state='RUNNING',attempts=q.attempts+1,lease_token=gen_random_uuid(),lease_until=now()+interval '120 seconds' WHERE q.id=picked.id RETURNING * INTO picked;
 RETURN QUERY SELECT picked.id,picked.lease_token,picked.kind,picked.subject,picked.version_id,connection_row.configuration;
END $$;
CREATE OR REPLACE FUNCTION eb.claim_storage_inspection() RETURNS TABLE(id uuid,lease_token uuid,kind text,subject text,version_id text,configuration jsonb) LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT * FROM eb.claim_storage_inspection(NULL::uuid) $$;
REVOKE ALL ON FUNCTION eb.claim_storage_inspection(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.claim_storage_inspection(uuid) TO exitbond_storage_restore;

CREATE OR REPLACE FUNCTION eb.wait_for_storage_inspection(jid uuid,expected_attempt integer) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE j recovery_jobs;outcome text;BEGIN
 SELECT * INTO j FROM recovery_jobs WHERE id=jid FOR UPDATE;
 IF session_user<>'exitbond_worker' OR j.requested_by IS DISTINCT FROM eb.user_id() OR j.state<>'RUNNING' OR j.attempts<>expected_attempt THEN RAISE EXCEPTION 'Job lease changed';END IF;
 outcome:=CASE WHEN j.dependency_rounds>=200000 OR j.dependency_started_at<now()-interval '24 hours' THEN 'BLOCKED' WHEN EXISTS(SELECT 1 FROM storage_inspections q WHERE q.job_id=jid AND q.state IN('PENDING','RUNNING')) THEN 'WAITING_DEPENDENCY' ELSE 'QUEUED' END;
 UPDATE recovery_jobs SET state=outcome,error_code=CASE WHEN outcome='BLOCKED' THEN 'STORAGE_DEPENDENCY_BUDGET_EXHAUSTED' ELSE 'STORAGE_INSPECTION_PENDING' END,lease_until=NULL,dependency_rounds=least(200000,dependency_rounds+1),dependency_started_at=coalesce(dependency_started_at,now()),updated_at=now() WHERE id=jid;
 RETURN outcome;
END $$;
CREATE OR REPLACE FUNCTION eb.recover_jobs() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 UPDATE recovery_jobs j SET state='CANCELLED',error_code='REQUESTER_AUTHORITY_REVOKED',lease_until=NULL,updated_at=now() WHERE j.state IN('QUEUED','RUNNING','WAITING_DEPENDENCY') AND NOT eb.recovery_operator(j.agreement_id,j.requested_by);
 UPDATE recovery_jobs SET state=CASE WHEN execution_failures>=2 THEN 'FAILED' ELSE 'QUEUED' END,execution_failures=least(3,execution_failures+1),error_code='WORKER_LEASE_EXPIRED',lease_until=NULL,updated_at=now() WHERE state='RUNNING' AND lease_until<now();
 UPDATE recovery_jobs SET state='BLOCKED',error_code='STORAGE_INSPECTION_STALE',updated_at=now() WHERE state='WAITING_DEPENDENCY' AND(updated_at<now()-interval '1 hour' OR dependency_started_at<now()-interval '24 hours');
 UPDATE recovery_jobs j SET state='QUEUED',error_code=NULL,updated_at=now() WHERE j.state='WAITING_DEPENDENCY' AND EXISTS(SELECT 1 FROM storage_inspections q WHERE q.job_id=j.id) AND NOT EXISTS(SELECT 1 FROM storage_inspections q WHERE q.job_id=j.id AND q.state IN('PENDING','RUNNING'));
END $$;
ALTER TABLE recovery_jobs ADD COLUMN execution_failures integer NOT NULL DEFAULT 0 CHECK(execution_failures BETWEEN 0 AND 3);
ALTER TABLE recovery_jobs ADD COLUMN dependency_rounds integer NOT NULL DEFAULT 0 CHECK(dependency_rounds BETWEEN 0 AND 200000);
ALTER TABLE recovery_jobs ADD COLUMN dependency_started_at timestamptz;
