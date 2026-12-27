ALTER TABLE recovery_jobs DROP CONSTRAINT recovery_jobs_state_check;
ALTER TABLE recovery_jobs ADD CONSTRAINT recovery_jobs_state_check CHECK(state IN('QUEUED','RUNNING','WAITING_DEPENDENCY','SUCCEEDED','FAILED','BLOCKED','CANCELLED'));
DROP INDEX one_active_job;
CREATE UNIQUE INDEX one_active_job ON recovery_jobs(agreement_id) WHERE state IN('QUEUED','RUNNING','WAITING_DEPENDENCY');
CREATE TABLE storage_inspections(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),job_id uuid NOT NULL REFERENCES recovery_jobs(id),connection_id uuid NOT NULL REFERENCES storage_connections(id),connection_revision integer NOT NULL,
 request_key text NOT NULL,kind text NOT NULL CHECK(kind IN('OBJECT_HEAD','MANIFEST_READ')),subject text NOT NULL,version_id text,generation integer NOT NULL CHECK(generation>0),
 state text NOT NULL DEFAULT 'PENDING' CHECK(state IN('PENDING','RUNNING','DONE','FAILED','CANCELLED')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),lease_token uuid,lease_until timestamptz,result jsonb,error_code text,created_at timestamptz NOT NULL DEFAULT now(),completed_at timestamptz,
 UNIQUE(job_id,request_key,generation)
);
ALTER TABLE storage_inspections ENABLE ROW LEVEL SECURITY;
CREATE POLICY storage_inspection_worker ON storage_inspections FOR SELECT TO exitbond_worker USING(EXISTS(SELECT 1 FROM recovery_jobs j WHERE j.id=job_id AND j.requested_by=eb.user_id() AND eb.agreement_access(j.agreement_id)));
GRANT SELECT ON storage_inspections TO exitbond_worker;
CREATE TABLE storage_inspection_attempts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),inspection_id uuid NOT NULL REFERENCES storage_inspections(id),attempt integer NOT NULL,outcome text NOT NULL,error_code text,occurred_at timestamptz NOT NULL DEFAULT now(),UNIQUE(inspection_id,attempt));
REVOKE ALL ON storage_inspection_attempts FROM PUBLIC;

CREATE FUNCTION eb.request_storage_inspection(jid uuid,expected_configuration jsonb,k text,s text,v text,refresh boolean) RETURNS TABLE(id uuid,state text,result jsonb,error_code text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE j recovery_jobs;c storage_connections;i storage_inspections;key text;next_generation integer;BEGIN
 SELECT * INTO j FROM recovery_jobs WHERE recovery_jobs.id=jid FOR UPDATE;
 IF session_user<>'exitbond_worker' OR j.id IS NULL OR j.state<>'RUNNING' OR j.requested_by IS DISTINCT FROM eb.user_id() OR NOT eb.recovery_operator(j.agreement_id,eb.user_id()) THEN RAISE EXCEPTION 'Inspection job access denied';END IF;
 SELECT sc.* INTO c FROM storage_connections sc JOIN agreement_connections ac ON ac.storage_id=sc.id WHERE ac.agreement_id=j.agreement_id;
 IF c.id IS NULL OR c.kind<>'AWS_S3' OR c.state<>'HEALTHY' OR c.configuration IS DISTINCT FROM expected_configuration THEN RAISE EXCEPTION 'Storage binding or revision changed';END IF;
 IF k='MANIFEST_READ' THEN IF s<>jid::text OR v IS NOT NULL THEN RAISE EXCEPTION 'Manifest scope denied';END IF;
 ELSIF k='OBJECT_HEAD' THEN
  IF s !~ '^[a-f0-9]{64}$' OR (v IS NOT NULL AND(length(v)<1 OR length(v)>1024)) OR NOT EXISTS(SELECT 1 FROM upload_checkpoints u WHERE u.job_id=jid AND u.object_key=(c.configuration->>'prefix')||'/objects/'||s AND(v IS NULL OR u.completed_version=v)) THEN RAISE EXCEPTION 'Object inspection requires this job upload checkpoint';END IF;
 ELSE RAISE EXCEPTION 'Unknown inspection action';END IF;
 key:=k||':'||s||':'||coalesce(v,'');
 SELECT * INTO i FROM storage_inspections q WHERE q.job_id=jid AND q.request_key=key ORDER BY q.generation DESC LIMIT 1;
 IF i.id IS NOT NULL AND(i.connection_id<>c.id OR i.connection_revision<>c.revision) THEN RAISE EXCEPTION 'Inspection configuration changed';END IF;
 IF i.id IS NOT NULL AND(NOT refresh OR i.state IN('PENDING','RUNNING')) THEN RETURN QUERY SELECT i.id,i.state,i.result,i.error_code;RETURN;END IF;
 IF (SELECT count(*) FROM storage_inspections q WHERE q.job_id=jid)>200000 THEN RAISE EXCEPTION 'Inspection quota exceeded';END IF;
 next_generation:=coalesce(i.generation,0)+1;
 INSERT INTO storage_inspections(job_id,connection_id,connection_revision,request_key,kind,subject,version_id,generation) VALUES(jid,c.id,c.revision,key,k,s,v,next_generation) RETURNING * INTO i;
 RETURN QUERY SELECT i.id,i.state,i.result,i.error_code;
END $$;

CREATE FUNCTION eb.claim_storage_inspection() RETURNS TABLE(id uuid,lease_token uuid,kind text,subject text,version_id text,configuration jsonb) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE i storage_inspections;c storage_connections;BEGIN
 IF session_user<>'exitbond_storage_restore' THEN RAISE EXCEPTION 'Restore identity required';END IF;
 INSERT INTO storage_inspection_attempts(inspection_id,attempt,outcome,error_code) SELECT q.id,q.attempts,'LEASE_EXPIRED','LEASE_EXPIRED' FROM storage_inspections q WHERE q.state='RUNNING' AND q.lease_until<=now() ON CONFLICT DO NOTHING;
 UPDATE storage_inspections q SET state=CASE WHEN q.attempts>=3 THEN 'FAILED' ELSE 'PENDING' END,lease_token=NULL,lease_until=NULL,error_code='LEASE_EXPIRED' WHERE q.state='RUNNING' AND q.lease_until<=now();
 UPDATE storage_inspections q SET state='CANCELLED',error_code='AUTHORITY_OR_CONNECTION_CHANGED',lease_token=NULL,lease_until=NULL FROM recovery_jobs j,storage_connections c,agreement_connections a WHERE q.job_id=j.id AND q.connection_id=c.id AND a.agreement_id=j.agreement_id AND q.state IN('PENDING','RUNNING') AND(j.state NOT IN('RUNNING','WAITING_DEPENDENCY') OR NOT eb.recovery_operator(j.agreement_id,j.requested_by) OR c.state<>'HEALTHY' OR c.revision<>q.connection_revision OR a.storage_id<>c.id);
 SELECT * INTO i FROM storage_inspections q WHERE q.state='PENDING' ORDER BY q.created_at,q.id FOR UPDATE SKIP LOCKED LIMIT 1;
 IF i.id IS NULL THEN RETURN;END IF;
 SELECT * INTO c FROM storage_connections WHERE storage_connections.id=i.connection_id;
 UPDATE storage_inspections q SET state='RUNNING',attempts=q.attempts+1,lease_token=gen_random_uuid(),lease_until=now()+interval '120 seconds' WHERE q.id=i.id RETURNING * INTO i;
 RETURN QUERY SELECT i.id,i.lease_token,i.kind,i.subject,i.version_id,c.configuration;
END $$;

CREATE FUNCTION eb.complete_storage_inspection(iid uuid,token uuid,passed boolean,details jsonb) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE i storage_inspections;j recovery_jobs;c storage_connections;outcome text;BEGIN
 IF session_user<>'exitbond_storage_restore' THEN RAISE EXCEPTION 'Restore identity required';END IF;
 SELECT * INTO i FROM storage_inspections WHERE id=iid FOR UPDATE;
 IF i.id IS NULL OR i.state<>'RUNNING' OR i.lease_token IS DISTINCT FROM token OR i.lease_until<=now() THEN RAISE EXCEPTION 'Inspection lease expired or replaced';END IF;
 SELECT * INTO j FROM recovery_jobs WHERE id=i.job_id FOR UPDATE;
 SELECT * INTO c FROM storage_connections WHERE id=i.connection_id;
 IF j.state NOT IN('RUNNING','WAITING_DEPENDENCY') OR NOT eb.recovery_operator(j.agreement_id,j.requested_by) OR c.state<>'HEALTHY' OR c.revision<>i.connection_revision OR NOT EXISTS(SELECT 1 FROM agreement_connections a WHERE a.agreement_id=j.agreement_id AND a.storage_id=c.id) THEN outcome='CANCELLED';
 ELSIF passed THEN outcome='DONE';ELSE outcome=CASE WHEN i.attempts>=3 THEN 'FAILED' ELSE 'PENDING' END;END IF;
 IF octet_length(details::text)>9*1024*1024 THEN RAISE EXCEPTION 'Inspection result quota';END IF;
 INSERT INTO storage_inspection_attempts(inspection_id,attempt,outcome,error_code) VALUES(i.id,i.attempts,outcome,CASE WHEN outcome='DONE' THEN NULL ELSE 'INSPECTION_FAILED' END);
 UPDATE storage_inspections SET state=outcome,result=CASE WHEN outcome='DONE' THEN details ELSE NULL END,error_code=CASE WHEN outcome='DONE' THEN NULL ELSE 'INSPECTION_FAILED' END,completed_at=CASE WHEN outcome IN('DONE','FAILED','CANCELLED') THEN now() ELSE NULL END,lease_token=NULL,lease_until=NULL WHERE id=i.id;
 IF j.state='WAITING_DEPENDENCY' AND NOT EXISTS(SELECT 1 FROM storage_inspections q WHERE q.job_id=j.id AND q.state IN('PENDING','RUNNING')) THEN UPDATE recovery_jobs SET state='QUEUED',error_code=NULL,updated_at=now() WHERE id=j.id;END IF;
 RETURN outcome;
END $$;

CREATE FUNCTION eb.wait_for_storage_inspection(jid uuid,expected_attempt integer) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE j recovery_jobs;outcome text;BEGIN
 SELECT * INTO j FROM recovery_jobs WHERE id=jid FOR UPDATE;
 IF session_user<>'exitbond_worker' OR j.requested_by IS DISTINCT FROM eb.user_id() OR j.state<>'RUNNING' OR j.attempts<>expected_attempt THEN RAISE EXCEPTION 'Job lease changed';END IF;
 outcome:=CASE WHEN EXISTS(SELECT 1 FROM storage_inspections q WHERE q.job_id=jid AND q.state IN('PENDING','RUNNING')) THEN 'WAITING_DEPENDENCY' ELSE 'QUEUED' END;
 UPDATE recovery_jobs SET state=outcome,error_code='STORAGE_INSPECTION_PENDING',lease_until=NULL,updated_at=now() WHERE id=jid;
 RETURN outcome;
END $$;

CREATE OR REPLACE FUNCTION eb.recover_jobs() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 UPDATE recovery_jobs j SET state='CANCELLED',error_code='REQUESTER_AUTHORITY_REVOKED',lease_until=NULL,updated_at=now() WHERE j.state IN('QUEUED','RUNNING','WAITING_DEPENDENCY') AND NOT eb.recovery_operator(j.agreement_id,j.requested_by);
 UPDATE recovery_jobs SET state=CASE WHEN attempts>=3 THEN 'FAILED' ELSE 'QUEUED' END,error_code='WORKER_LEASE_EXPIRED',lease_until=NULL,updated_at=now() WHERE state='RUNNING' AND lease_until<now();
 UPDATE recovery_jobs SET state='BLOCKED',error_code='STORAGE_INSPECTION_STALE',updated_at=now() WHERE state='WAITING_DEPENDENCY' AND updated_at<now()-interval '1 hour';
 UPDATE recovery_jobs j SET state='QUEUED',error_code=NULL,updated_at=now() WHERE j.state='WAITING_DEPENDENCY' AND EXISTS(SELECT 1 FROM storage_inspections q WHERE q.job_id=j.id) AND NOT EXISTS(SELECT 1 FROM storage_inspections q WHERE q.job_id=j.id AND q.state IN('PENDING','RUNNING'));
END $$;

CREATE OR REPLACE FUNCTION eb.cancel_recovery_work(target uuid,drill boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE agreement uuid;a agreements;changed integer;actor_org uuid;BEGIN
 IF drill THEN SELECT s.agreement_id INTO agreement FROM recovery_drill_jobs j JOIN snapshots s ON s.id=j.snapshot_id WHERE j.id=target FOR UPDATE OF j;
 ELSE SELECT agreement_id INTO agreement FROM recovery_jobs WHERE id=target FOR UPDATE;END IF;
 IF agreement IS NULL OR NOT eb.recovery_operator(agreement,eb.user_id()) THEN RAISE EXCEPTION 'Recovery authority required';END IF;
 IF drill THEN UPDATE recovery_drill_jobs SET state='CANCELLED',lease_until=NULL,error_code='CANCELLED_BY_AUTHORIZED_USER',updated_at=now() WHERE id=target AND state IN('QUEUED','RUNNING');
 ELSE UPDATE recovery_jobs SET state='CANCELLED',lease_until=NULL,error_code='CANCELLED_BY_AUTHORIZED_USER',updated_at=now() WHERE id=target AND state IN('QUEUED','RUNNING','WAITING_DEPENDENCY');END IF;
 GET DIAGNOSTICS changed=ROW_COUNT;SELECT * INTO a FROM agreements WHERE id=agreement;
 actor_org:=CASE WHEN eb.member(a.customer_id) THEN a.customer_id ELSE a.vendor_id END;
 IF changed=1 THEN PERFORM eb.audit(actor_org,'recovery.work.cancelled',target::text,jsonb_build_object('drill',drill,'obligationsUnaffected',true));END IF;
 RETURN changed=1;
END $$;
REVOKE ALL ON FUNCTION eb.request_storage_inspection(uuid,jsonb,text,text,text,boolean),eb.claim_storage_inspection(),eb.complete_storage_inspection(uuid,uuid,boolean,jsonb),eb.wait_for_storage_inspection(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.request_storage_inspection(uuid,jsonb,text,text,text,boolean),eb.wait_for_storage_inspection(uuid,integer) TO exitbond_worker;
GRANT EXECUTE ON FUNCTION eb.claim_storage_inspection(),eb.complete_storage_inspection(uuid,uuid,boolean,jsonb) TO exitbond_storage_restore;
