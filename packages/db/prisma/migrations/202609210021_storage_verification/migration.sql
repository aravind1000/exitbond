-- Distinct non-bypass login roles. Passwords are provisioned outside SQL/state by an authorized operator.
CREATE ROLE exitbond_storage_export LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE exitbond_storage_restore LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE exitbond_storage_maintenance LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
GRANT USAGE ON SCHEMA eb TO exitbond_storage_export,exitbond_storage_restore,exitbond_storage_maintenance;

CREATE TABLE storage_verification_batches(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),connection_id uuid NOT NULL REFERENCES storage_connections(id),
 organization_id uuid NOT NULL REFERENCES organizations(id),requested_by uuid NOT NULL REFERENCES users(id),
 connection_revision integer NOT NULL CHECK(connection_revision>0),created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE storage_connections ADD COLUMN verification_batch_id uuid REFERENCES storage_verification_batches(id);
CREATE TABLE storage_verification_jobs(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),batch_id uuid NOT NULL REFERENCES storage_verification_batches(id),
 purpose text NOT NULL CHECK(purpose IN('export','restore','maintenance')),
 state text NOT NULL DEFAULT 'PENDING' CHECK(state IN('PENDING','RUNNING','PASSED','FAILED','CANCELLED')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),available_at timestamptz NOT NULL DEFAULT now(),
 lease_token uuid,lease_until timestamptz,last_error text,checked_at timestamptz,report jsonb,
 UNIQUE(batch_id,purpose)
);
CREATE INDEX storage_verification_due ON storage_verification_jobs(purpose,state,available_at);
CREATE TABLE storage_verification_attempts(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),job_id uuid NOT NULL REFERENCES storage_verification_jobs(id),
 attempt integer NOT NULL CHECK(attempt BETWEEN 1 AND 3),outcome text NOT NULL CHECK(outcome IN('PASSED','FAILED','LEASE_EXPIRED','CANCELLED')),
 error_code text,occurred_at timestamptz NOT NULL DEFAULT now(),UNIQUE(job_id,attempt)
);
ALTER TABLE storage_verification_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage_verification_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage_verification_attempts ENABLE ROW LEVEL SECURITY;
CREATE POLICY storage_batch_customer ON storage_verification_batches FOR SELECT USING(eb.role(organization_id)='customer_owner');
CREATE POLICY storage_job_customer ON storage_verification_jobs FOR SELECT USING(EXISTS(SELECT 1 FROM storage_verification_batches b WHERE b.id=batch_id));
CREATE POLICY storage_attempt_customer ON storage_verification_attempts FOR SELECT USING(EXISTS(SELECT 1 FROM storage_verification_jobs j WHERE j.id=job_id));
GRANT SELECT ON storage_verification_batches,storage_verification_jobs,storage_verification_attempts TO exitbond_app;

CREATE FUNCTION eb.request_storage_verification(cid uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE c storage_connections;bid uuid;BEGIN
 SELECT * INTO c FROM storage_connections WHERE id=cid FOR UPDATE;
 IF c.id IS NULL OR c.kind<>'AWS_S3' OR c.state='REVOKED' OR eb.role(c.organization_id) IS DISTINCT FROM 'customer_owner' THEN RAISE EXCEPTION 'Storage verification denied';END IF;
 IF c.verification_batch_id IS NOT NULL AND EXISTS(SELECT 1 FROM storage_verification_jobs WHERE batch_id=c.verification_batch_id AND state IN('PENDING','RUNNING')) THEN RETURN c.verification_batch_id;END IF;
 INSERT INTO storage_verification_batches(connection_id,organization_id,requested_by,connection_revision) VALUES(c.id,c.organization_id,eb.user_id(),c.revision) RETURNING id INTO bid;
 INSERT INTO storage_verification_jobs(batch_id,purpose) SELECT bid,p FROM unnest(ARRAY['export','restore','maintenance']) p;
 UPDATE storage_connections SET verification_batch_id=bid,state='UNVERIFIED',last_error=NULL WHERE id=cid;
 PERFORM eb.audit(c.organization_id,'storage.verification_requested',cid::text,jsonb_build_object('batchId',bid,'revision',c.revision));
 RETURN bid;
END $$;

CREATE FUNCTION eb.claim_storage_verification(p text) RETURNS TABLE(id uuid,lease_token uuid,attempt integer,configuration jsonb,connection_id uuid,connection_revision integer,export_probe jsonb) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE j storage_verification_jobs;b storage_verification_batches;c storage_connections;BEGIN
 IF p NOT IN('export','restore','maintenance') OR session_user<>('exitbond_storage_'||p) THEN RAISE EXCEPTION 'Purpose identity mismatch';END IF;
 INSERT INTO storage_verification_attempts(job_id,attempt,outcome,error_code)
 SELECT q.id,q.attempts,'LEASE_EXPIRED','LEASE_EXPIRED' FROM storage_verification_jobs q WHERE q.purpose=p AND q.state='RUNNING' AND q.lease_until<=now() ON CONFLICT DO NOTHING;
 UPDATE storage_verification_jobs q SET state=CASE WHEN q.attempts>=3 THEN 'FAILED' ELSE 'PENDING' END,lease_token=NULL,lease_until=NULL,last_error='LEASE_EXPIRED' WHERE q.purpose=p AND q.state='RUNNING' AND q.lease_until<=now();
 UPDATE storage_verification_jobs q SET state='CANCELLED',last_error='CONNECTION_OR_REQUESTER_REVOKED',lease_token=NULL,lease_until=NULL
 FROM storage_verification_batches v,storage_connections s WHERE q.batch_id=v.id AND s.id=v.connection_id AND q.purpose=p AND q.state IN('PENDING','RUNNING') AND(s.state='REVOKED' OR s.revision<>v.connection_revision OR s.verification_batch_id<>v.id OR NOT EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.user_id=v.requested_by AND m.organization_id=v.organization_id AND m.role='customer_owner' AND m.revoked_at IS NULL AND NOT u.disabled));
 SELECT * INTO j FROM storage_verification_jobs q WHERE q.purpose=p AND q.state='PENDING' AND q.available_at<=now() AND q.attempts<3 AND(p='export' OR EXISTS(SELECT 1 FROM storage_verification_jobs e WHERE e.batch_id=q.batch_id AND e.purpose='export' AND e.state='PASSED')) ORDER BY q.available_at,q.id FOR UPDATE SKIP LOCKED LIMIT 1;
 IF j.id IS NULL THEN RETURN;END IF;
 SELECT * INTO b FROM storage_verification_batches WHERE storage_verification_batches.id=j.batch_id;
 SELECT * INTO c FROM storage_connections WHERE storage_connections.id=b.connection_id;
 UPDATE storage_verification_jobs q SET state='RUNNING',attempts=q.attempts+1,lease_token=gen_random_uuid(),lease_until=now()+interval '120 seconds' WHERE q.id=j.id RETURNING * INTO j;
 RETURN QUERY SELECT j.id,j.lease_token,j.attempts,c.configuration,c.id,c.revision,(SELECT e.report->'probe' FROM storage_verification_jobs e WHERE e.batch_id=j.batch_id AND e.purpose='export' AND e.state='PASSED');
END $$;

CREATE FUNCTION eb.complete_storage_verification(jid uuid,token uuid,passed boolean,details jsonb) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE j storage_verification_jobs;b storage_verification_batches;c storage_connections;result text;BEGIN
 SELECT * INTO j FROM storage_verification_jobs WHERE id=jid FOR UPDATE;
 IF j.id IS NULL OR session_user<>('exitbond_storage_'||j.purpose) THEN RAISE EXCEPTION 'Purpose identity mismatch';END IF;
 IF j.state<>'RUNNING' OR j.lease_token IS DISTINCT FROM token OR j.lease_until<=now() THEN RAISE EXCEPTION 'Verification lease expired or replaced';END IF;
 SELECT * INTO b FROM storage_verification_batches WHERE id=j.batch_id;
 SELECT * INTO c FROM storage_connections WHERE id=b.connection_id FOR UPDATE;
 IF c.state='REVOKED' OR c.revision<>b.connection_revision OR c.verification_batch_id<>b.id OR NOT EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.user_id=b.requested_by AND m.organization_id=b.organization_id AND m.role='customer_owner' AND m.revoked_at IS NULL AND NOT u.disabled) THEN result='CANCELLED';
 ELSIF passed THEN result='PASSED';ELSE result=CASE WHEN j.attempts>=3 THEN 'FAILED' ELSE 'PENDING' END;END IF;
 IF details IS NOT NULL AND (jsonb_typeof(details)<>'object' OR octet_length(details::text)>4096) THEN RAISE EXCEPTION 'Invalid sanitized report';END IF;
 INSERT INTO storage_verification_attempts(job_id,attempt,outcome,error_code) VALUES(j.id,j.attempts,CASE WHEN result='PENDING' THEN 'FAILED' ELSE result END,CASE WHEN result='PASSED' THEN NULL ELSE 'PURPOSE_VERIFICATION_FAILED' END);
 UPDATE storage_verification_jobs SET state=result,lease_token=NULL,lease_until=NULL,available_at=now()+make_interval(secs=>j.attempts*15),last_error=CASE WHEN result='PASSED' THEN NULL ELSE 'PURPOSE_VERIFICATION_FAILED' END,checked_at=now(),report=CASE WHEN result='PASSED' THEN details ELSE NULL END WHERE id=jid;
 IF c.verification_batch_id=b.id AND c.state<>'REVOKED' AND c.revision=b.connection_revision THEN
  IF EXISTS(SELECT 1 FROM storage_verification_jobs WHERE batch_id=b.id AND state IN('FAILED','CANCELLED')) THEN UPDATE storage_connections SET state='DEGRADED',last_error='PURPOSE_VERIFICATION_FAILED',last_checked_at=now() WHERE id=c.id;
  ELSIF (SELECT count(*) FROM storage_verification_jobs WHERE batch_id=b.id AND state='PASSED')=3 THEN UPDATE storage_connections SET state='HEALTHY',last_error=NULL,last_checked_at=now() WHERE id=c.id;END IF;
 END IF;
 PERFORM set_config('exitbond.user_id',b.requested_by::text,true);
 PERFORM eb.audit(b.organization_id,'storage.purpose_checked',c.id::text,jsonb_build_object('batchId',b.id,'purpose',j.purpose,'attempt',j.attempts,'outcome',result));
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION eb.request_storage_verification(uuid),eb.claim_storage_verification(text),eb.complete_storage_verification(uuid,uuid,boolean,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.request_storage_verification(uuid) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.claim_storage_verification(text),eb.complete_storage_verification(uuid,uuid,boolean,jsonb) TO exitbond_storage_export,exitbond_storage_restore,exitbond_storage_maintenance;
