-- Upload side effects are not atomic with PostgreSQL. Fence durable state, retain unknown outcomes,
-- and permit restart only for known409 plus exact-upload-generation restore evidence of absence.
ALTER TABLE upload_checkpoints ADD COLUMN connection_id uuid REFERENCES storage_connections(id);
ALTER TABLE upload_checkpoints ADD COLUMN connection_revision integer CHECK(connection_revision>0);
ALTER TABLE upload_checkpoints ADD CONSTRAINT upload_connection_binding CHECK((connection_id IS NULL)=(connection_revision IS NULL));
REVOKE INSERT,UPDATE,DELETE ON upload_checkpoints FROM exitbond_worker;
ALTER TABLE storage_inspections DROP CONSTRAINT storage_inspections_kind_check;
ALTER TABLE storage_inspections ADD CONSTRAINT storage_inspections_kind_check CHECK(kind IN('OBJECT_HEAD','MANIFEST_READ','OBJECT_OUTCOME'));

CREATE FUNCTION eb.upload_connection(jid uuid,expected_attempt integer,expected_config jsonb) RETURNS storage_connections LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE j recovery_jobs;c storage_connections;BEGIN
 SELECT * INTO j FROM recovery_jobs WHERE id=jid FOR UPDATE;
 IF session_user<>'exitbond_worker' OR j.id IS NULL OR j.requested_by IS DISTINCT FROM eb.user_id() OR j.state<>'RUNNING' OR expected_attempt IS NULL OR j.attempts<>expected_attempt OR j.lease_until IS NULL OR j.lease_until<=now() OR NOT eb.recovery_operator(j.agreement_id,j.requested_by) THEN RAISE EXCEPTION 'Upload lease or authority changed';END IF;
 SELECT sc.* INTO c FROM storage_connections sc JOIN agreement_connections ac ON ac.storage_id=sc.id AND ac.agreement_id=j.agreement_id FOR SHARE OF sc;
 IF c.id IS NULL OR c.kind<>'AWS_S3' OR c.state<>'HEALTHY' OR c.configuration IS DISTINCT FROM expected_config THEN RAISE EXCEPTION 'Upload storage configuration changed';END IF;
 RETURN c;
END $$;
CREATE FUNCTION eb.assert_upload_authority(jid uuid,expected_attempt integer,expected_config jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN PERFORM eb.upload_connection(jid,expected_attempt,expected_config);END $$;
CREATE FUNCTION eb.read_upload_checkpoint(jid uuid,expected_attempt integer,expected_config jsonb,target_key text) RETURNS TABLE(checkpoint jsonb,completed_version text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE c storage_connections;u upload_checkpoints;BEGIN
 c:=eb.upload_connection(jid,expected_attempt,expected_config);
 IF target_key !~ ('^'||(c.configuration->>'prefix')||'/objects/[a-f0-9]{64}$') THEN RAISE EXCEPTION 'Upload object scope denied';END IF;
 SELECT * INTO u FROM upload_checkpoints WHERE job_id=jid AND object_key=target_key;
 IF u.job_id IS NULL THEN RETURN;END IF;
 IF u.connection_id IS DISTINCT FROM c.id OR u.connection_revision IS DISTINCT FROM c.revision THEN RAISE EXCEPTION 'Historical upload checkpoint needs explicit binding review';END IF;
 RETURN QUERY SELECT u.checkpoint,u.completed_version;
END $$;
CREATE FUNCTION eb.cas_upload_checkpoint(jid uuid,expected_attempt integer,expected_config jsonb,target_key text,expected jsonb,next_value jsonb) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE c storage_connections;u upload_checkpoints;old_state text;new_state text;part jsonb;part_no integer:=0;BEGIN
 c:=eb.upload_connection(jid,expected_attempt,expected_config);
 IF jsonb_typeof(next_value) IS DISTINCT FROM 'object' OR next_value->>'key' IS DISTINCT FROM target_key OR target_key IS DISTINCT FROM (c.configuration->>'prefix')||'/objects/'||(next_value->>'sha256') OR coalesce(next_value->>'sha256','') !~ '^[a-f0-9]{64}$' OR coalesce(next_value->>'storageBinding','') !~ '^[a-f0-9]{64}$' OR length(coalesce(next_value->>'uploadId','')) NOT BETWEEN 1 AND 2048 OR coalesce(next_value->>'size','') !~ '^[0-9]+$' OR (next_value->>'size')::numeric>least(coalesce((c.configuration->>'maxObjectBytes')::numeric,1073741824),5368709120) OR coalesce(next_value->>'restartCount','') !~ '^[0-3]$' OR jsonb_typeof(next_value->'parts') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Invalid upload checkpoint';END IF;
 IF octet_length(next_value::text)>1048576 OR jsonb_array_length(next_value->'parts')>1000 OR EXISTS(SELECT 1 FROM jsonb_object_keys(next_value) k WHERE k NOT IN('uploadId','key','sha256','size','parts','state','storageBinding','restartCount','completion')) THEN RAISE EXCEPTION 'Upload checkpoint quota or field denied';END IF;
 FOR part IN SELECT value FROM jsonb_array_elements(next_value->'parts') LOOP
  part_no:=part_no+1;
  IF jsonb_typeof(part) IS DISTINCT FROM 'object' OR part->>'PartNumber' IS DISTINCT FROM part_no::text OR length(coalesce(part->>'ETag','')) NOT BETWEEN 1 AND 1024 OR coalesce(part->>'ChecksumSHA256','') !~ '^[A-Za-z0-9+/]{43}=$' OR EXISTS(SELECT 1 FROM jsonb_object_keys(part) k WHERE k NOT IN('PartNumber','ETag','ChecksumSHA256')) THEN RAISE EXCEPTION 'Invalid upload part checkpoint';END IF;
 END LOOP;
 SELECT * INTO u FROM upload_checkpoints WHERE job_id=jid AND object_key=target_key FOR UPDATE;
 IF u.completed_version IS NOT NULL OR u.checkpoint IS DISTINCT FROM expected THEN RETURN false;END IF;
 IF u.job_id IS NOT NULL AND(u.connection_id IS DISTINCT FROM c.id OR u.connection_revision IS DISTINCT FROM c.revision) THEN RAISE EXCEPTION 'Upload checkpoint configuration changed';END IF;
 old_state:=expected->>'state';new_state:=next_value->>'state';
 IF new_state IS NULL OR new_state NOT IN('UPLOADING','COMPLETING','RESTARTING') THEN RAISE EXCEPTION 'Unknown upload checkpoint state';END IF;
 IF expected IS NULL THEN
  IF next_value->>'restartCount'<>'0' OR next_value->'parts'<>'[]'::jsonb OR next_value ? 'completion' OR NOT(new_state='UPLOADING' OR(new_state='COMPLETING' AND next_value->>'size'='0' AND next_value->>'uploadId' LIKE 'put:%')) THEN RAISE EXCEPTION 'Invalid initial upload state';END IF;
 ELSE
  IF (expected-ARRAY['state','parts','completion','restartCount','uploadId']) IS DISTINCT FROM(next_value-ARRAY['state','parts','completion','restartCount','uploadId']) THEN RAISE EXCEPTION 'Upload immutable binding changed';END IF;
  IF old_state='UPLOADING' AND new_state='UPLOADING' THEN
   IF next_value->>'uploadId' IS DISTINCT FROM expected->>'uploadId' OR next_value->>'restartCount' IS DISTINCT FROM expected->>'restartCount' OR next_value ? 'completion' OR NOT(next_value->'parts' @> expected->'parts') OR jsonb_array_length(next_value->'parts')<>jsonb_array_length(expected->'parts')+1 THEN RAISE EXCEPTION 'Invalid upload progress';END IF;
  ELSIF old_state='UPLOADING' AND new_state='COMPLETING' THEN
   IF(next_value-'state') IS DISTINCT FROM(expected-'state') THEN RAISE EXCEPTION 'Invalid completion transition';END IF;
  ELSIF old_state='COMPLETING' AND new_state='COMPLETING' THEN
   IF expected ? 'completion' OR coalesce(next_value->>'completion','') NOT IN('CONFLICT_409','PRECONDITION_412') OR(next_value-'completion') IS DISTINCT FROM expected THEN RAISE EXCEPTION 'Invalid known completion outcome';END IF;
  ELSIF old_state='COMPLETING' AND new_state='RESTARTING' THEN
   IF expected->>'completion' IS DISTINCT FROM 'CONFLICT_409' OR(next_value-ARRAY['state','restartCount']) IS DISTINCT FROM(expected-ARRAY['state','restartCount']) OR(next_value->>'restartCount')::integer<>(expected->>'restartCount')::integer+1 OR NOT EXISTS(SELECT 1 FROM storage_inspections i WHERE i.job_id=jid AND i.connection_id=c.id AND i.connection_revision=c.revision AND i.kind='OBJECT_OUTCOME' AND i.subject=expected->>'sha256' AND i.version_id=expected->>'uploadId' AND i.state='DONE' AND i.result='null'::jsonb) THEN RAISE EXCEPTION 'Restart requires exact-generation absence evidence';END IF;
  ELSIF old_state='RESTARTING' AND new_state='UPLOADING' THEN
   IF next_value->>'uploadId'=expected->>'uploadId' OR next_value->>'restartCount' IS DISTINCT FROM expected->>'restartCount' OR next_value->'parts'<>'[]'::jsonb OR next_value ? 'completion' THEN RAISE EXCEPTION 'Restart must use a new multipart upload';END IF;
  ELSE RAISE EXCEPTION 'Upload transition denied';END IF;
 END IF;
 INSERT INTO upload_checkpoints(job_id,object_key,checkpoint,connection_id,connection_revision) VALUES(jid,target_key,next_value,c.id,c.revision) ON CONFLICT(job_id,object_key) DO UPDATE SET checkpoint=excluded.checkpoint,updated_at=now();
 RETURN true;
END $$;
CREATE FUNCTION eb.complete_upload_checkpoint(jid uuid,expected_attempt integer,expected_config jsonb,target_key text,expected jsonb,version text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE c storage_connections;u upload_checkpoints;BEGIN
 c:=eb.upload_connection(jid,expected_attempt,expected_config);
 SELECT * INTO u FROM upload_checkpoints WHERE job_id=jid AND object_key=target_key FOR UPDATE;
 IF u.job_id IS NULL OR u.connection_id IS DISTINCT FROM c.id OR u.connection_revision IS DISTINCT FROM c.revision OR expected->>'key' IS DISTINCT FROM target_key OR expected->>'state' IS DISTINCT FROM 'COMPLETING' OR length(coalesce(version,'')) NOT BETWEEN 1 AND 1024 THEN RAISE EXCEPTION 'Upload completion binding denied';END IF;
 IF u.completed_version=version THEN RETURN;END IF;
 IF u.completed_version IS NOT NULL OR u.checkpoint IS DISTINCT FROM expected THEN RAISE EXCEPTION 'Upload checkpoint race';END IF;
 UPDATE upload_checkpoints SET checkpoint=NULL,completed_version=version,updated_at=now() WHERE job_id=jid AND object_key=target_key;
END $$;
CREATE FUNCTION eb.request_upload_outcome(jid uuid,expected_attempt integer,expected_config jsonb,digest text,upload text) RETURNS TABLE(id uuid,state text,result jsonb,error_code text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE c storage_connections;u upload_checkpoints;i storage_inspections;request text;BEGIN
 c:=eb.upload_connection(jid,expected_attempt,expected_config);
 SELECT * INTO u FROM upload_checkpoints WHERE job_id=jid AND object_key=(c.configuration->>'prefix')||'/objects/'||digest;
 IF u.connection_id IS DISTINCT FROM c.id OR u.connection_revision IS DISTINCT FROM c.revision OR u.checkpoint->>'state' IS DISTINCT FROM 'COMPLETING' OR u.checkpoint->>'sha256' IS DISTINCT FROM digest OR u.checkpoint->>'uploadId' IS DISTINCT FROM upload THEN RAISE EXCEPTION 'Upload outcome scope denied';END IF;
 request:='OBJECT_OUTCOME:'||digest||':'||upload;
 SELECT * INTO i FROM storage_inspections q WHERE q.job_id=jid AND q.request_key=request ORDER BY generation DESC LIMIT 1;
 IF i.id IS NOT NULL THEN
  IF i.connection_id IS DISTINCT FROM c.id OR i.connection_revision IS DISTINCT FROM c.revision THEN RAISE EXCEPTION 'Upload outcome configuration changed';END IF;
  RETURN QUERY SELECT i.id,i.state,i.result,i.error_code;RETURN;
 END IF;
 IF(SELECT count(*) FROM storage_inspections q WHERE q.job_id=jid)>=200000 THEN RAISE EXCEPTION 'Inspection quota exceeded';END IF;
 INSERT INTO storage_inspections(job_id,connection_id,connection_revision,request_key,kind,subject,version_id,generation) VALUES(jid,c.id,c.revision,request,'OBJECT_OUTCOME',digest,upload,1) RETURNING * INTO i;
 RETURN QUERY SELECT i.id,i.state,i.result,i.error_code;
END $$;
-- Additional generation guard runs inside the existing lease-fenced restore completion transaction.
CREATE FUNCTION eb.guard_upload_outcome_result() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$ BEGIN
 IF NEW.kind='OBJECT_OUTCOME' AND NEW.state='DONE' THEN
  IF NOT EXISTS(SELECT 1 FROM upload_checkpoints u WHERE u.job_id=NEW.job_id AND u.connection_id=NEW.connection_id AND u.connection_revision=NEW.connection_revision AND u.checkpoint->>'sha256'=NEW.subject AND u.checkpoint->>'uploadId'=NEW.version_id AND u.checkpoint->>'state'='COMPLETING') THEN RAISE EXCEPTION 'Upload outcome generation changed';END IF;
  IF NEW.result IS NULL OR (NEW.result<>'null'::jsonb AND(jsonb_typeof(NEW.result)<>'object' OR NEW.result->>'sha256' IS DISTINCT FROM NEW.subject OR length(coalesce(NEW.result->>'versionId','')) NOT BETWEEN 1 AND 1024 OR coalesce(NEW.result->>'size','') !~ '^[0-9]+$')) THEN RAISE EXCEPTION 'Invalid upload outcome result';END IF;
 END IF;RETURN NEW;
END $$;
CREATE TRIGGER upload_outcome_generation BEFORE UPDATE ON storage_inspections FOR EACH ROW EXECUTE FUNCTION eb.guard_upload_outcome_result();
REVOKE ALL ON FUNCTION eb.upload_connection(uuid,integer,jsonb),eb.assert_upload_authority(uuid,integer,jsonb),eb.read_upload_checkpoint(uuid,integer,jsonb,text),eb.cas_upload_checkpoint(uuid,integer,jsonb,text,jsonb,jsonb),eb.complete_upload_checkpoint(uuid,integer,jsonb,text,jsonb,text),eb.request_upload_outcome(uuid,integer,jsonb,text,text),eb.guard_upload_outcome_result() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.assert_upload_authority(uuid,integer,jsonb),eb.read_upload_checkpoint(uuid,integer,jsonb,text),eb.cas_upload_checkpoint(uuid,integer,jsonb,text,jsonb,jsonb),eb.complete_upload_checkpoint(uuid,integer,jsonb,text,jsonb,text),eb.request_upload_outcome(uuid,integer,jsonb,text,text) TO exitbond_worker;
