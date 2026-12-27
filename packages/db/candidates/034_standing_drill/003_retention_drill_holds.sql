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
