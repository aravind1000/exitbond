CREATE TABLE snapshot_retention(snapshot_id uuid PRIMARY KEY REFERENCES snapshots(id),retain_until timestamptz NOT NULL,immutable_until timestamptz,approved_by uuid NOT NULL REFERENCES users(id),approved_at timestamptz NOT NULL DEFAULT now(),reason text NOT NULL CHECK(length(reason) BETWEEN 20 AND 1000),revision integer NOT NULL DEFAULT 1);
CREATE TABLE snapshot_holds(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),snapshot_id uuid NOT NULL REFERENCES snapshots(id),reference text NOT NULL CHECK(length(reference) BETWEEN 10 AND 300),created_at timestamptz NOT NULL DEFAULT now(),released_at timestamptz,release_reference text,CHECK((released_at IS NULL)=(release_reference IS NULL)));
CREATE TABLE snapshot_references(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),snapshot_id uuid NOT NULL REFERENCES snapshots(id),kind text NOT NULL CHECK(kind IN('CLAIM','MIGRATION','CUSTOMER_COPY','DRILL','LEGAL')),reference_id text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),released_at timestamptz,UNIQUE(snapshot_id,kind,reference_id));
CREATE TABLE snapshot_tombstones(snapshot_id uuid PRIMARY KEY REFERENCES snapshots(id),manifest_digest text NOT NULL,storage_key text NOT NULL,actor_id uuid NOT NULL REFERENCES users(id),reason text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),physical_state text NOT NULL DEFAULT 'CUSTOMER_OBJECTS_RETAINED' CHECK(physical_state='CUSTOMER_OBJECTS_RETAINED'));
ALTER TABLE snapshot_retention ENABLE ROW LEVEL SECURITY; ALTER TABLE snapshot_holds ENABLE ROW LEVEL SECURITY; ALTER TABLE snapshot_references ENABLE ROW LEVEL SECURITY; ALTER TABLE snapshot_tombstones ENABLE ROW LEVEL SECURITY;
CREATE POLICY retention_access ON snapshot_retention FOR SELECT USING(EXISTS(SELECT 1 FROM snapshots s WHERE s.id=snapshot_id AND eb.agreement_access(s.agreement_id)));
CREATE POLICY holds_access ON snapshot_holds FOR SELECT USING(EXISTS(SELECT 1 FROM snapshots s WHERE s.id=snapshot_id AND eb.agreement_access(s.agreement_id)));
CREATE POLICY references_access ON snapshot_references FOR SELECT USING(EXISTS(SELECT 1 FROM snapshots s WHERE s.id=snapshot_id AND eb.agreement_access(s.agreement_id)));
CREATE POLICY tombstone_access ON snapshot_tombstones FOR SELECT USING(EXISTS(SELECT 1 FROM snapshots s WHERE s.id=snapshot_id AND eb.agreement_access(s.agreement_id)));
GRANT SELECT ON snapshot_retention,snapshot_holds,snapshot_references,snapshot_tombstones TO exitbond_app,exitbond_worker;
-- Holds/reference release is deliberately unavailable to ordinary application and worker identities.
-- Separate audited security/migration administration must record an authentic hold/release authority.
CREATE FUNCTION eb.approve_snapshot_retention(target uuid,retained_until timestamptz,reason_value text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE s snapshots; a agreements;
BEGIN
 SELECT * INTO s FROM snapshots WHERE id=target FOR UPDATE;
 SELECT * INTO a FROM agreements WHERE id=s.agreement_id;
 IF s.id IS NULL OR eb.role(a.customer_id) IS DISTINCT FROM 'customer_owner' THEN RAISE EXCEPTION 'Customer owner authority required'; END IF;
 IF s.state='DELETED' OR length(reason_value) NOT BETWEEN 20 AND 1000 OR retained_until IS NULL OR retained_until<a.notice_deadline THEN RAISE EXCEPTION 'Retention must preserve the complete claim tail'; END IF;
 INSERT INTO snapshot_retention(snapshot_id,retain_until,approved_by,reason) VALUES(target,retained_until,eb.user_id(),reason_value) ON CONFLICT(snapshot_id) DO UPDATE SET retain_until=greatest(snapshot_retention.retain_until,excluded.retain_until),approved_by=excluded.approved_by,approved_at=now(),reason=excluded.reason,revision=snapshot_retention.revision+1;
 PERFORM eb.audit(a.customer_id,'snapshot.retention.approved',target::text,jsonb_build_object('retainUntil',retained_until,'customerObjectsRetained',true));
END $$;
CREATE FUNCTION eb.tombstone_snapshot(target uuid,reason_value text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE s snapshots; a agreements; retention snapshot_retention;
BEGIN
 SELECT * INTO s FROM snapshots WHERE id=target FOR UPDATE;
 SELECT * INTO a FROM agreements WHERE id=s.agreement_id FOR UPDATE;
 IF s.id IS NULL OR eb.role(a.customer_id) IS DISTINCT FROM 'customer_owner' THEN RAISE EXCEPTION 'Customer owner authority required'; END IF;
 IF s.state='DELETED' THEN RETURN; END IF;
 SELECT * INTO retention FROM snapshot_retention WHERE snapshot_id=target FOR UPDATE;
 IF retention.snapshot_id IS NULL OR now()<=retention.retain_until OR now()<=a.notice_deadline OR (retention.immutable_until IS NOT NULL AND now()<=retention.immutable_until) OR length(reason_value) NOT BETWEEN 20 AND 1000 THEN RAISE EXCEPTION 'Retention or immutable period has not elapsed'; END IF;
 IF EXISTS(SELECT 1 FROM snapshot_holds WHERE snapshot_id=target AND released_at IS NULL) OR EXISTS(SELECT 1 FROM snapshot_references WHERE snapshot_id=target AND released_at IS NULL) OR EXISTS(SELECT 1 FROM recovery_drill_jobs WHERE snapshot_id=target AND state IN('QUEUED','RUNNING')) THEN RAISE EXCEPTION 'Snapshot has active holds or references'; END IF;
 IF EXISTS(SELECT 1 FROM claims WHERE agreement_id=a.id AND state<>'WITHDRAWN') OR EXISTS(SELECT 1 FROM migration_requests m JOIN claims c ON c.id=m.claim_id WHERE c.agreement_id=a.id AND m.state NOT IN('PAID','CANCELLED')) OR a.finalized_allocation>0 OR a.financial_status<>'UNFUNDED' OR EXISTS(SELECT 1 FROM escrow_bindings WHERE agreement_id=a.id) THEN RAISE EXCEPTION 'Financial or claim clearance required; indexed zero alone is insufficient'; END IF;
 IF target=(SELECT snap.id FROM snapshots snap WHERE snap.agreement_id=a.id AND snap.state<>'DELETED' AND (snap.state='VERIFIED' OR EXISTS(SELECT 1 FROM recovery_drill_jobs d WHERE d.snapshot_id=snap.id AND d.state='SUCCEEDED')) ORDER BY snap.created_at DESC,snap.id DESC LIMIT 1) THEN RAISE EXCEPTION 'Last verified snapshot is protected'; END IF;
 INSERT INTO snapshot_tombstones(snapshot_id,manifest_digest,storage_key,actor_id,reason) VALUES(target,s.manifest_digest,s.storage_key,eb.user_id(),reason_value);
 UPDATE snapshots SET state='DELETED' WHERE id=target;
 PERFORM eb.audit(a.customer_id,'snapshot.tombstoned',target::text,jsonb_build_object('manifestDigest',s.manifest_digest,'physicalState','CUSTOMER_OBJECTS_RETAINED'));
END $$;
CREATE FUNCTION eb.expire_recovery_reports() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE changed integer;
BEGIN
 UPDATE snapshots SET state='STALE' WHERE state='VERIFIED' AND (report#>>'{report,expiresAt}')::timestamptz<=now();
 GET DIAGNOSTICS changed=ROW_COUNT;
 UPDATE agreements a SET recovery_status='STALE',revision=revision+1 WHERE a.recovery_status='HEALTHY' AND NOT EXISTS(SELECT 1 FROM snapshots s WHERE s.agreement_id=a.id AND s.state='VERIFIED' AND (s.report#>>'{report,expiresAt}')::timestamptz>now());
 RETURN changed;
END $$;
REVOKE ALL ON FUNCTION eb.approve_snapshot_retention(uuid,timestamptz,text),eb.tombstone_snapshot(uuid,text),eb.expire_recovery_reports() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.approve_snapshot_retention(uuid,timestamptz,text),eb.tombstone_snapshot(uuid,text) TO exitbond_app;
GRANT EXECUTE ON FUNCTION eb.expire_recovery_reports() TO exitbond_worker;
