CREATE TABLE source_connections(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES organizations(id),created_by uuid NOT NULL REFERENCES users(id),name text NOT NULL,kind text NOT NULL DEFAULT 'BOOKSTACK' CHECK(kind='BOOKSTACK'),base_url text NOT NULL,network_path_id text,credential_ciphertext text NOT NULL,credential_version integer NOT NULL DEFAULT 1 CHECK(credential_version>0),state text NOT NULL DEFAULT 'UNVERIFIED' CHECK(state IN('UNVERIFIED','HEALTHY','DEGRADED','REVOKED')),observed_version text,last_checked_at timestamptz,last_error text,revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE storage_connections(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES organizations(id),created_by uuid NOT NULL REFERENCES users(id),name text NOT NULL,kind text NOT NULL CHECK(kind IN('AWS_S3','LOCAL_DEV')),configuration jsonb NOT NULL,recipients jsonb NOT NULL,state text NOT NULL DEFAULT 'UNVERIFIED' CHECK(state IN('UNVERIFIED','HEALTHY','DEGRADED','REVOKED')),last_checked_at timestamptz,last_error text,revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE agreement_connections(agreement_id uuid PRIMARY KEY REFERENCES agreements(id),source_id uuid REFERENCES source_connections(id),storage_id uuid REFERENCES storage_connections(id),revision integer NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE upload_checkpoints(job_id uuid NOT NULL REFERENCES recovery_jobs(id),object_key text NOT NULL,checkpoint jsonb,completed_version text,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(job_id,object_key));
ALTER TABLE source_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE agreement_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE upload_checkpoints ENABLE ROW LEVEL SECURITY;
CREATE POLICY source_manager ON source_connections USING(eb.role(organization_id) IN('vendor_owner','vendor_admin')) WITH CHECK(eb.role(organization_id) IN('vendor_owner','vendor_admin') AND created_by=eb.user_id());
CREATE POLICY storage_owner ON storage_connections USING(eb.role(organization_id)='customer_owner') WITH CHECK(eb.role(organization_id)='customer_owner' AND created_by=eb.user_id());
CREATE POLICY binding_party ON agreement_connections FOR SELECT USING(eb.agreement_access(agreement_id));
CREATE POLICY upload_worker ON upload_checkpoints USING(EXISTS(SELECT 1 FROM recovery_jobs j WHERE j.id=job_id AND eb.agreement_access(j.agreement_id))) WITH CHECK(EXISTS(SELECT 1 FROM recovery_jobs j WHERE j.id=job_id AND eb.agreement_access(j.agreement_id)));
GRANT SELECT,INSERT,UPDATE ON source_connections,storage_connections TO exitbond_app;
GRANT SELECT ON agreement_connections TO exitbond_app,exitbond_worker;
GRANT SELECT,INSERT,UPDATE ON upload_checkpoints TO exitbond_worker;
CREATE FUNCTION eb.bind_agreement_connection(aid uuid,cid uuid,connection_kind text,expected_revision integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ DECLARE a agreements;binding agreement_connections;BEGIN
 SELECT * INTO a FROM agreements WHERE id=aid FOR UPDATE;
 IF a.id IS NULL THEN RAISE EXCEPTION 'Agreement unavailable';END IF;
 IF connection_kind='SOURCE' THEN
  IF eb.role(a.vendor_id) NOT IN('vendor_owner','vendor_admin') OR eb.role(a.vendor_id) IS NULL OR NOT EXISTS(SELECT 1 FROM source_connections WHERE id=cid AND organization_id=a.vendor_id AND state='HEALTHY') THEN RAISE EXCEPTION 'Source binding denied';END IF;
 ELSIF connection_kind='STORAGE' THEN
  IF eb.role(a.customer_id) IS DISTINCT FROM 'customer_owner' OR NOT EXISTS(SELECT 1 FROM storage_connections WHERE id=cid AND organization_id=a.customer_id AND state='HEALTHY') THEN RAISE EXCEPTION 'Storage binding denied';END IF;
 ELSE RAISE EXCEPTION 'Invalid connection kind';END IF;
 SELECT * INTO binding FROM agreement_connections WHERE agreement_id=aid FOR UPDATE;
 IF binding.agreement_id IS NULL THEN
  IF expected_revision<>0 THEN RAISE EXCEPTION 'Connection revision conflict';END IF;
  INSERT INTO agreement_connections(agreement_id,source_id,storage_id) VALUES(aid,CASE WHEN connection_kind='SOURCE' THEN cid ELSE NULL END,CASE WHEN connection_kind='STORAGE' THEN cid ELSE NULL END) RETURNING * INTO binding;
 ELSE
  IF binding.revision<>expected_revision THEN RAISE EXCEPTION 'Connection revision conflict';END IF;
  UPDATE agreement_connections SET source_id=CASE WHEN connection_kind='SOURCE' THEN cid ELSE source_id END,storage_id=CASE WHEN connection_kind='STORAGE' THEN cid ELSE storage_id END,revision=revision+1,updated_at=now() WHERE agreement_id=aid RETURNING * INTO binding;
 END IF;
 PERFORM eb.audit(CASE WHEN connection_kind='SOURCE' THEN a.vendor_id ELSE a.customer_id END,'agreement.connection_bound',aid::text,jsonb_build_object('kind',connection_kind,'connectionId',cid,'revision',binding.revision));RETURN binding.revision;
END $$;
CREATE FUNCTION eb.connections_for_job(jid uuid) RETURNS TABLE(source_id uuid,source_organization_id uuid,base_url text,network_path_id text,credential_ciphertext text,credential_version integer,storage_kind text,storage_configuration jsonb,recipients jsonb) LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT s.id,s.organization_id,s.base_url,s.network_path_id,s.credential_ciphertext,s.credential_version,t.kind,t.configuration,t.recipients
 FROM recovery_jobs j JOIN agreements a ON a.id=j.agreement_id JOIN agreement_connections c ON c.agreement_id=a.id JOIN source_connections s ON s.id=c.source_id AND s.organization_id=a.vendor_id JOIN storage_connections t ON t.id=c.storage_id AND t.organization_id=a.customer_id
 WHERE j.id=jid AND j.state='RUNNING' AND j.requested_by=eb.user_id() AND eb.agreement_access(a.id) AND s.state='HEALTHY' AND t.state='HEALTHY';
$$;
REVOKE ALL ON FUNCTION eb.bind_agreement_connection(uuid,uuid,text,integer),eb.connections_for_job(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.bind_agreement_connection(uuid,uuid,text,integer) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.connections_for_job(uuid) TO exitbond_worker;
