-- DRAFT036: outside active migration discovery until actual upgrade/revalidation acceptance passes.
-- Same accepted job, same isolated task, same ciphertext, same cumulative transport counter.
CREATE TABLE drill_legacy_revalidations(
 job_id uuid PRIMARY KEY REFERENCES recovery_drill_jobs(id),original_grant_id uuid NOT NULL REFERENCES drill_grants(id),
 current_grant_id uuid NOT NULL UNIQUE REFERENCES drill_grants(id),snapshot_id uuid NOT NULL REFERENCES snapshots(id),
 terms_digest text NOT NULL,manifest_digest text NOT NULL,recipient_fingerprint text NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE drill_resource_attestations(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),job_id uuid NOT NULL UNIQUE REFERENCES drill_legacy_revalidations(job_id),
 grant_id uuid NOT NULL REFERENCES drill_grants(id),dispatch_id uuid NOT NULL REFERENCES isolated_drill_dispatches(id),task_arn text NOT NULL,
 assessment jsonb NOT NULL,assessment_digest text NOT NULL CHECK(assessment_digest~'^[a-f0-9]{64}$'),recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(assessment_digest=encode(digest(convert_to(eb.drill_canonical_json(assessment),'UTF8'),'sha256'),'hex'))
);
CREATE TABLE drill_revalidation_events(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,job_id uuid NOT NULL REFERENCES drill_legacy_revalidations(job_id),
 code text NOT NULL CHECK(code~'^[A-Z0-9_]{1,100}$'),details jsonb NOT NULL DEFAULT '{}'::jsonb,occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE drill_legacy_revalidations ENABLE ROW LEVEL SECURITY;
ALTER TABLE drill_resource_attestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE drill_revalidation_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY legacy_drill_visibility ON drill_legacy_revalidations FOR SELECT USING(EXISTS(SELECT 1 FROM snapshots s WHERE s.id=snapshot_id AND eb.agreement_access(s.agreement_id)));
CREATE POLICY legacy_assessment_visibility ON drill_resource_attestations FOR SELECT USING(EXISTS(SELECT 1 FROM drill_legacy_revalidations l WHERE l.job_id=drill_resource_attestations.job_id));
CREATE POLICY legacy_remediation_visibility ON drill_revalidation_events FOR SELECT USING(EXISTS(SELECT 1 FROM drill_legacy_revalidations l WHERE l.job_id=drill_revalidation_events.job_id));
GRANT SELECT ON drill_legacy_revalidations,drill_resource_attestations,drill_revalidation_events TO exitbond_app;
CREATE FUNCTION eb.drill_revalidation_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$ BEGIN RAISE EXCEPTION 'Immutable recovery revalidation evidence';END $$;
CREATE TRIGGER resource_attestations_append_only BEFORE UPDATE OR DELETE ON drill_resource_attestations FOR EACH ROW EXECUTE FUNCTION eb.drill_revalidation_append_only();
CREATE TRIGGER revalidation_events_append_only BEFORE UPDATE OR DELETE ON drill_revalidation_events FOR EACH ROW EXECUTE FUNCTION eb.drill_revalidation_append_only();
-- Only work actually accepted under the old schema is eligible; later malformed exports are not a bootstrap bypass.
INSERT INTO drill_legacy_revalidations(job_id,original_grant_id,current_grant_id,snapshot_id,terms_digest,manifest_digest,recipient_fingerprint)
 SELECT j.id,g.id,g.id,s.id,g.terms_digest,g.manifest_digest,g.recipient_fingerprint
 FROM recovery_drill_jobs j JOIN drill_grants g ON g.id=j.requested_grant_id JOIN snapshots s ON s.id=j.snapshot_id
 WHERE g.standing_authority_id IS NULL AND g.approved_at IS NOT NULL AND s.drill_resource_assessment IS NULL
 AND j.created_at<(SELECT applied_at FROM exitbond_migrations WHERE name='202609210034_standing_drill')
 AND g.approved_at<(SELECT applied_at FROM exitbond_migrations WHERE name='202609210034_standing_drill')
 AND(j.state IN('QUEUED','RUNNING','WAITING_DEPENDENCY') OR(j.state='BLOCKED' AND j.error_code='ISOLATED_RESOURCE_PROFILE_UNAVAILABLE'));
INSERT INTO drill_revalidation_events(job_id,code,details)
 SELECT job_id,'UPGRADE_RESOURCE_REVALIDATION_REQUIRED',jsonb_build_object('originalGrantId',original_grant_id,'snapshotNotRewritten',true) FROM drill_legacy_revalidations;
UPDATE recovery_drill_jobs j SET state='WAITING_DEPENDENCY',error_code='RESOURCE_REVALIDATION_REQUIRED',lease_until=NULL,updated_at=now()
 FROM drill_legacy_revalidations l WHERE j.id=l.job_id AND j.state IN('QUEUED','BLOCKED','WAITING_DEPENDENCY');

CREATE FUNCTION eb.legacy_drill_inspection_allowed(gid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM drill_legacy_revalidations l JOIN recovery_drill_jobs j ON j.id=l.job_id
 JOIN drill_grants g ON g.id=l.current_grant_id JOIN snapshots s ON s.id=l.snapshot_id JOIN agreements a ON a.id=s.agreement_id
 JOIN memberships m ON m.organization_id=g.customer_id AND m.user_id=g.approved_by JOIN users u ON u.id=m.user_id
 WHERE g.id=gid AND j.requested_grant_id=gid AND j.snapshot_id=s.id AND g.snapshot_id=s.id AND g.standing_authority_id IS NULL
 AND g.state='ACTIVE' AND g.expires_at>now() AND g.approved_by IS NOT NULL AND g.ciphertext_base64 IS NOT NULL
 AND m.role='customer_owner' AND m.revoked_at IS NULL AND NOT u.disabled AND a.customer_id=g.customer_id AND a.acceptance='ACCEPTED'
 AND a.terms_digest=l.terms_digest AND g.terms_digest=l.terms_digest AND s.manifest_digest=l.manifest_digest AND g.manifest_digest=l.manifest_digest
 AND s.state IN('EXPORTED','VERIFIED','STALE') AND g.recipient_fingerprint=l.recipient_fingerprint
 AND s.encryption_recipient_fingerprints ? g.recipient_fingerprint AND eb.distinct_drill_recipients(s.encryption_recipient_fingerprints)
 AND a.terms->'scope'->'recipientFingerprints' ? g.recipient_fingerprint AND eb.recovery_operator(a.id,j.requested_by)) $$;
CREATE FUNCTION eb.drill_effective_resource(gid uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT coalesce(s.drill_resource_assessment,(SELECT r.assessment FROM drill_resource_attestations r JOIN drill_legacy_revalidations l ON l.job_id=r.job_id WHERE l.current_grant_id=g.id AND l.snapshot_id=s.id AND l.manifest_digest=s.manifest_digest))
 FROM drill_grants g JOIN snapshots s ON s.id=g.snapshot_id WHERE g.id=gid $$;
ALTER FUNCTION eb.drill_grant_valid(uuid) RENAME TO drill_grant_valid_pre036;
CREATE FUNCTION eb.drill_grant_valid(gid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT eb.drill_grant_valid_pre036(gid) OR(eb.legacy_drill_inspection_allowed(gid) AND eb.drill_resource_current(eb.drill_effective_resource(gid))) $$;
CREATE FUNCTION eb.drill_execution_allowed(gid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT eb.drill_grant_valid(gid) OR(eb.legacy_drill_inspection_allowed(gid) AND NOT EXISTS(SELECT 1 FROM drill_resource_attestations r JOIN drill_legacy_revalidations l ON l.job_id=r.job_id WHERE l.current_grant_id=gid)) $$;
ALTER FUNCTION eb.isolated_drill_candidates() RENAME TO isolated_drill_candidates_pre036;
CREATE FUNCTION eb.isolated_drill_candidates() RETURNS TABLE(job_id uuid,grant_id uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'Dispatcher role required';END IF;
 UPDATE recovery_drill_jobs j SET state='WAITING_DEPENDENCY',error_code=CASE WHEN eb.legacy_drill_inspection_allowed(l.current_grant_id) THEN 'RESOURCE_REVALIDATION_REQUIRED' ELSE 'CUSTOMER_REAUTHORIZATION_REQUIRED' END,lease_until=NULL,updated_at=now()
 FROM drill_legacy_revalidations l WHERE j.id=l.job_id AND j.state IN('QUEUED','WAITING_DEPENDENCY','BLOCKED')
 AND NOT EXISTS(SELECT 1 FROM isolated_drill_dispatches d WHERE d.job_id=j.id);
 RETURN QUERY SELECT c.job_id,c.grant_id FROM eb.isolated_drill_candidates_pre036() c;
 RETURN QUERY SELECT j.id,l.current_grant_id FROM drill_legacy_revalidations l JOIN recovery_drill_jobs j ON j.id=l.job_id
 WHERE j.state='WAITING_DEPENDENCY' AND eb.drill_execution_allowed(l.current_grant_id)
 AND NOT EXISTS(SELECT 1 FROM isolated_drill_dispatches d WHERE d.job_id=j.id) ORDER BY j.created_at LIMIT 10;
END $$;
CREATE OR REPLACE FUNCTION eb.prepare_isolated_drill(did uuid,jid uuid,gid uuid,config jsonb,request_json text,request_hash text,token uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE j recovery_drill_jobs;g drill_grants;authority uuid;BEGIN
 IF session_user<>'exitbond_worker' THEN RAISE EXCEPTION 'Dispatcher role required';END IF;
 SELECT standing_authority_id INTO authority FROM drill_grants WHERE id=gid;
 IF authority IS NOT NULL THEN PERFORM id FROM standing_drill_authorities WHERE id=authority FOR UPDATE;END IF;
 SELECT * INTO g FROM drill_grants WHERE id=gid FOR UPDATE;SELECT * INTO j FROM recovery_drill_jobs WHERE id=jid FOR UPDATE;
 IF j.id IS NULL OR j.state NOT IN('QUEUED','WAITING_DEPENDENCY') OR j.requested_grant_id IS DISTINCT FROM gid OR g.snapshot_id<>j.snapshot_id OR NOT eb.drill_execution_allowed(gid) OR NOT eb.recovery_operator((SELECT agreement_id FROM snapshots WHERE id=j.snapshot_id),j.requested_by) THEN RETURN false;END IF;
 IF j.state='WAITING_DEPENDENCY' AND NOT EXISTS(SELECT 1 FROM drill_legacy_revalidations l WHERE l.job_id=j.id AND l.current_grant_id=gid) THEN RETURN false;END IF;
 IF(request_json::jsonb->>'clientToken') IS DISTINCT FROM token::text OR(request_json::jsonb->>'startedBy') IS DISTINCT FROM did::text THEN RAISE EXCEPTION 'Dispatch request binding mismatch';END IF;
 INSERT INTO isolated_drill_dispatches(id,job_id,grant_id,configuration,request_text,request_digest,client_token) VALUES(did,jid,gid,config,request_json,request_hash,token) ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RETURN false;END IF;
 UPDATE recovery_drill_jobs SET state='RUNNING',attempts=attempts+1,lease_until=g.expires_at,error_code=NULL,updated_at=now() WHERE id=jid;
 INSERT INTO inbox_events(event_id,consumer) SELECT id,'standing-isolated-dispatcher' FROM outbox_events WHERE aggregate_id=jid AND event_type='drill.isolated.ready.v1' ON CONFLICT DO NOTHING;
 UPDATE outbox_events SET dispatched_at=coalesce(dispatched_at,now()),attempts=attempts+1 WHERE aggregate_id=jid AND event_type='drill.isolated.ready.v1';
 INSERT INTO isolated_drill_events(dispatch_id,state,event_code) VALUES(did,'PREPARED','REQUEST_DURABLY_PREPARED');RETURN true;END $$;
CREATE OR REPLACE FUNCTION eb.dispatch_authorized(did uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM isolated_drill_dispatches d JOIN recovery_drill_jobs j ON j.id=d.job_id JOIN snapshots s ON s.id=j.snapshot_id WHERE d.id=did AND d.state IN('PREPARED','SUBMITTING','UNKNOWN','STARTED') AND j.state='RUNNING' AND eb.drill_execution_allowed(d.grant_id) AND eb.recovery_operator(s.agreement_id,j.requested_by)) $$;
CREATE OR REPLACE FUNCTION eb.authorize_drill_broker(did uuid,task text,bytes integer) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d isolated_drill_dispatches;g drill_grants;j recovery_drill_jobs;s snapshots;c storage_connections;aid uuid;resource jsonb;revalidation boolean;BEGIN
 IF session_user<>'exitbond_drill_broker' OR bytes NOT BETWEEN 0 AND 2097152 THEN RAISE EXCEPTION 'Broker role or bounded response budget denied';END IF;
 SELECT dg.standing_authority_id INTO aid FROM isolated_drill_dispatches dd JOIN drill_grants dg ON dg.id=dd.grant_id WHERE dd.id=did;
 IF aid IS NOT NULL THEN PERFORM id FROM standing_drill_authorities WHERE id=aid FOR UPDATE;END IF;
 SELECT * INTO d FROM isolated_drill_dispatches WHERE id=did FOR UPDATE;SELECT * INTO g FROM drill_grants WHERE id=d.grant_id;
 IF d.id IS NULL OR d.state<>'STARTED' OR d.task_arn IS DISTINCT FROM task OR NOT eb.dispatch_authorized(did) OR d.served_requests>=20000 OR d.served_bytes+bytes>g.transport_budget THEN RAISE EXCEPTION 'Drill capability denied';END IF;
 SELECT * INTO j FROM recovery_drill_jobs WHERE id=d.job_id;SELECT * INTO s FROM snapshots WHERE id=j.snapshot_id;
 resource:=eb.drill_effective_resource(g.id);revalidation:=resource IS NULL AND eb.legacy_drill_inspection_allowed(g.id);
 SELECT sc.* INTO c FROM storage_connections sc JOIN agreement_connections ac ON ac.storage_id=sc.id WHERE ac.agreement_id=s.agreement_id;
 IF c.id IS NULL OR c.kind<>'AWS_S3' OR c.state<>'HEALTHY' OR c.organization_id<>g.customer_id OR(NOT revalidation AND NOT eb.drill_resource_current(resource)) THEN RAISE EXCEPTION 'Authorized admitted customer storage unavailable';END IF;
 UPDATE isolated_drill_dispatches SET served_bytes=served_bytes+bytes,served_requests=served_requests+1 WHERE id=did;
 RETURN jsonb_build_object('dispatchId',d.id,'jobId',d.job_id,'taskArn',d.task_arn,'configuration',d.configuration,'grantId',g.id,'snapshotId',s.id,'agreementId',s.agreement_id,'termsDigest',g.terms_digest,'manifestDigest',g.manifest_digest,'recipientFingerprint',g.recipient_fingerprint,'expiresAt',g.expires_at,'wrappingKeyArn',g.wrapping_key_arn,'wrappingKeyFingerprint',g.wrapping_key_fingerprint,'ciphertextBase64',g.ciphertext_base64,'storageKey',s.storage_key,'publicationId',s.job_id,'objectCount',s.object_count,'storageConfiguration',c.configuration,'resourceAssessment',resource,'requiresResourceRevalidation',revalidation,'recipientFingerprints',s.encryption_recipient_fingerprints);
END $$;
CREATE FUNCTION eb.record_drill_resource_attestation(did uuid,task text,assessment_value jsonb,recipients jsonb) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d isolated_drill_dispatches;g drill_grants;j recovery_drill_jobs;s snapshots;l drill_legacy_revalidations;prior drill_resource_attestations;BEGIN
 IF session_user<>'exitbond_drill_broker' OR octet_length(assessment_value::text)>4096 THEN RAISE EXCEPTION 'Trusted bounded isolated inspection required';END IF;
 SELECT * INTO d FROM isolated_drill_dispatches WHERE id=did FOR UPDATE;SELECT * INTO g FROM drill_grants WHERE id=d.grant_id;
 SELECT * INTO j FROM recovery_drill_jobs WHERE id=d.job_id FOR UPDATE;SELECT * INTO s FROM snapshots WHERE id=j.snapshot_id;SELECT * INTO l FROM drill_legacy_revalidations WHERE job_id=j.id;
 IF l.job_id IS NULL OR l.current_grant_id IS DISTINCT FROM g.id OR d.state<>'STARTED' OR d.task_arn IS DISTINCT FROM task OR j.state<>'RUNNING' OR NOT eb.legacy_drill_inspection_allowed(g.id)
 OR NOT eb.drill_resource_current(assessment_value) OR(assessment_value->>'objectCount')::integer<>s.object_count
 OR recipients IS DISTINCT FROM s.encryption_recipient_fingerprints THEN RAISE EXCEPTION 'Exact legacy isolated resource binding denied';END IF;
 SELECT * INTO prior FROM drill_resource_attestations WHERE job_id=j.id;
 IF prior.id IS NOT NULL THEN
  IF prior.assessment IS DISTINCT FROM assessment_value OR prior.dispatch_id<>did OR prior.task_arn<>task OR prior.grant_id<>g.id THEN RAISE EXCEPTION 'Immutable resource attestation conflict';END IF;
  RETURN true;
 END IF;
 INSERT INTO drill_resource_attestations(job_id,grant_id,dispatch_id,task_arn,assessment,assessment_digest) VALUES(j.id,g.id,did,task,assessment_value,encode(digest(convert_to(eb.drill_canonical_json(assessment_value),'UTF8'),'sha256'),'hex'));
 INSERT INTO drill_revalidation_events(job_id,code,details) VALUES(j.id,'SAME_TASK_ARTIFACT_REVALIDATED',jsonb_build_object('dispatchId',did,'sameTransportBudget',true,'snapshotNotRewritten',true));
 RETURN true;END $$;
ALTER FUNCTION eb.complete_isolated_drill(uuid,text,jsonb,boolean) RENAME TO complete_isolated_drill_pre036;
CREATE FUNCTION eb.complete_isolated_drill(did uuid,task text,signed jsonb,passed boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$BEGIN
 IF session_user<>'exitbond_drill_broker' OR NOT EXISTS(SELECT 1 FROM isolated_drill_dispatches d WHERE d.id=did AND eb.drill_grant_valid(d.grant_id)) THEN RETURN false;END IF;
 RETURN eb.complete_isolated_drill_pre036(did,task,signed,passed);END $$;
REVOKE ALL ON FUNCTION eb.drill_revalidation_append_only(),eb.legacy_drill_inspection_allowed(uuid),eb.drill_effective_resource(uuid),eb.drill_grant_valid(uuid),eb.drill_execution_allowed(uuid),eb.isolated_drill_candidates(),eb.record_drill_resource_attestation(uuid,text,jsonb,jsonb),eb.complete_isolated_drill(uuid,text,jsonb,boolean),eb.isolated_drill_candidates_pre036(),eb.complete_isolated_drill_pre036(uuid,text,jsonb,boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION eb.isolated_drill_candidates_pre036() FROM exitbond_worker;
REVOKE EXECUTE ON FUNCTION eb.complete_isolated_drill_pre036(uuid,text,jsonb,boolean) FROM exitbond_drill_broker;
GRANT EXECUTE ON FUNCTION eb.isolated_drill_candidates() TO exitbond_worker;
GRANT EXECUTE ON FUNCTION eb.record_drill_resource_attestation(uuid,text,jsonb,jsonb),eb.complete_isolated_drill(uuid,text,jsonb,boolean) TO exitbond_drill_broker;
-- Explicit replacement consent is permitted only before any task has been broadcast.
-- An uncertain or already-started task requires separate operator reconciliation, never a new launch.
CREATE TABLE drill_reauthorization_requests(
 grant_id uuid PRIMARY KEY REFERENCES drill_grants(id),job_id uuid NOT NULL REFERENCES drill_legacy_revalidations(job_id),
 prior_grant_id uuid NOT NULL REFERENCES drill_grants(id),created_by uuid NOT NULL REFERENCES users(id),approval_session uuid NOT NULL REFERENCES sessions(id),created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE drill_reauthorization_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY drill_reauthorization_customer ON drill_reauthorization_requests FOR SELECT USING(EXISTS(SELECT 1 FROM drill_grants g WHERE g.id=grant_id AND eb.role(g.customer_id)='customer_owner'));
GRANT SELECT ON drill_reauthorization_requests TO exitbond_app;
-- A narrow predicate for the HTTP preflight, not a grant of the generic MFA helper.
-- The mutation functions below independently recheck the same exact session inside their transaction.
CREATE FUNCTION eb.authorize_legacy_drill_reauthorization(jid uuid,sid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT session_user='exitbond_app' AND EXISTS(SELECT 1 FROM drill_legacy_revalidations l
 JOIN recovery_drill_jobs j ON j.id=l.job_id JOIN drill_grants g ON g.id=l.current_grant_id
 WHERE l.job_id=jid AND j.requested_grant_id=g.id AND j.snapshot_id=l.snapshot_id AND g.snapshot_id=l.snapshot_id
 AND g.terms_digest=l.terms_digest AND g.manifest_digest=l.manifest_digest AND g.recipient_fingerprint=l.recipient_fingerprint
 AND eb.standing_fresh_owner(g.customer_id,sid)) $$;
REVOKE ALL ON FUNCTION eb.authorize_legacy_drill_reauthorization(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.authorize_legacy_drill_reauthorization(uuid,uuid) TO exitbond_app;
CREATE FUNCTION eb.prepare_legacy_drill_reauthorization(jid uuid,key_arn text,key_fingerprint text,sid uuid) RETURNS drill_grants LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE l drill_legacy_revalidations;j recovery_drill_jobs;g drill_grants;next_grant drill_grants;BEGIN
 SELECT * INTO l FROM drill_legacy_revalidations WHERE job_id=jid FOR UPDATE;SELECT * INTO j FROM recovery_drill_jobs WHERE id=jid FOR UPDATE;SELECT * INTO g FROM drill_grants WHERE id=l.current_grant_id;
 IF l.job_id IS NULL OR NOT eb.standing_fresh_owner(g.customer_id,sid) THEN RAISE EXCEPTION 'Fresh customer owner session required' USING ERRCODE='42501';END IF;
 IF j.state<>'WAITING_DEPENDENCY' OR EXISTS(SELECT 1 FROM isolated_drill_dispatches d WHERE d.job_id=jid) THEN RAISE EXCEPTION 'No new execution is authorized while a previous dispatch exists' USING ERRCODE='23514';END IF;
 SELECT dg.* INTO next_grant FROM drill_reauthorization_requests r JOIN drill_grants dg ON dg.id=r.grant_id WHERE r.job_id=jid AND r.prior_grant_id=g.id AND dg.state='DRAFT' AND dg.expires_at>now() ORDER BY r.created_at DESC LIMIT 1;
 IF next_grant.id IS NOT NULL THEN
  IF next_grant.wrapping_key_arn<>key_arn OR next_grant.wrapping_key_fingerprint<>key_fingerprint THEN RAISE EXCEPTION 'Pending replacement key mismatch' USING ERRCODE='23514';END IF;
  RETURN next_grant;
 END IF;
 SELECT * INTO next_grant FROM eb.create_drill_grant(l.snapshot_id,l.recipient_fingerprint,key_arn,key_fingerprint);
 INSERT INTO drill_reauthorization_requests(grant_id,job_id,prior_grant_id,created_by,approval_session) VALUES(next_grant.id,jid,g.id,eb.user_id(),sid);
 INSERT INTO drill_revalidation_events(job_id,code,details) VALUES(jid,'EXPLICIT_REPLACEMENT_CONSENT_DRAFTED',jsonb_build_object('priorGrantId',g.id,'newGrantId',next_grant.id,'newExpiresAt',next_grant.expires_at));
 RETURN next_grant;END $$;
CREATE FUNCTION eb.approve_legacy_drill_reauthorization(gid uuid,ciphertext text,sid uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE r drill_reauthorization_requests;l drill_legacy_revalidations;j recovery_drill_jobs;g drill_grants;BEGIN
 SELECT * INTO r FROM drill_reauthorization_requests WHERE grant_id=gid;
 SELECT * INTO l FROM drill_legacy_revalidations WHERE job_id=r.job_id FOR UPDATE;SELECT * INTO j FROM recovery_drill_jobs WHERE id=r.job_id FOR UPDATE;SELECT * INTO g FROM drill_grants WHERE id=gid FOR UPDATE;
 IF r.grant_id IS NULL OR NOT eb.standing_fresh_owner(g.customer_id,sid) THEN RAISE EXCEPTION 'Fresh customer replacement consent required' USING ERRCODE='42501';END IF;
 IF g.state='ACTIVE' AND l.current_grant_id=g.id AND g.ciphertext_base64=ciphertext THEN RETURN j.id;END IF;
 IF j.state<>'WAITING_DEPENDENCY' OR l.current_grant_id<>r.prior_grant_id OR g.state<>'DRAFT' OR g.expires_at<=now()
 OR g.snapshot_id<>l.snapshot_id OR g.terms_digest<>l.terms_digest OR g.manifest_digest<>l.manifest_digest OR g.recipient_fingerprint<>l.recipient_fingerprint
 OR length(ciphertext)<>684 OR octet_length(decode(ciphertext,'base64'))<>512
 OR EXISTS(SELECT 1 FROM isolated_drill_dispatches d WHERE d.job_id=j.id) THEN RAISE EXCEPTION 'Exact unlaunched replacement consent denied' USING ERRCODE='23514';END IF;
 UPDATE drill_grants SET state='REVOKED',revoked_at=coalesce(revoked_at,now()) WHERE id=l.current_grant_id;
 UPDATE drill_grants SET state='ACTIVE',ciphertext_base64=ciphertext,approved_by=eb.user_id(),approved_at=now() WHERE id=gid;
 UPDATE drill_legacy_revalidations SET current_grant_id=gid WHERE job_id=j.id;
 UPDATE recovery_drill_jobs SET requested_grant_id=gid,error_code='RESOURCE_REVALIDATION_REQUIRED',updated_at=now() WHERE id=j.id;
 IF NOT eb.legacy_drill_inspection_allowed(gid) THEN RAISE EXCEPTION 'Replacement artifact binding or live authority invalid' USING ERRCODE='23514';END IF;
 INSERT INTO drill_revalidation_events(job_id,code,details) VALUES(j.id,'CUSTOMER_EXPLICITLY_REAUTHORIZED_ORIGINAL_JOB',jsonb_build_object('priorGrantId',r.prior_grant_id,'newGrantId',gid,'oldPathRevoked',true,'newExpiresAt',g.expires_at,'originalJobPreserved',true));
 PERFORM eb.audit(g.customer_id,'drill.legacy.reauthorized',j.id::text,jsonb_build_object('priorGrantId',r.prior_grant_id,'newGrantId',gid,'freshConsentNotSilentExtension',true));
 RETURN j.id;END $$;
REVOKE ALL ON FUNCTION eb.prepare_legacy_drill_reauthorization(uuid,text,text,uuid),eb.approve_legacy_drill_reauthorization(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.prepare_legacy_drill_reauthorization(uuid,text,text,uuid),eb.approve_legacy_drill_reauthorization(uuid,text,uuid) TO exitbond_app;
