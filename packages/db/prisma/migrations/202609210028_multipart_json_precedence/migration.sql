-- Correct generic JSON operator precedence without rewriting applied026 migration bytes.
CREATE OR REPLACE FUNCTION eb.cas_upload_checkpoint(jid uuid,expected_attempt integer,expected_config jsonb,target_key text,expected jsonb,next_value jsonb) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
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
   IF next_value->>'uploadId' IS DISTINCT FROM expected->>'uploadId' OR next_value->>'restartCount' IS DISTINCT FROM expected->>'restartCount' OR next_value ? 'completion' OR NOT((next_value->'parts') @> (expected->'parts')) OR jsonb_array_length(next_value->'parts')<>jsonb_array_length(expected->'parts')+1 THEN RAISE EXCEPTION 'Invalid upload progress';END IF;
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
