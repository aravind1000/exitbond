CREATE FUNCTION eb.claim_workflow_webhook() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE event_id_value uuid; envelope jsonb; org uuid; resource_id uuid; event_type_value text;
BEGIN
 IF TG_TABLE_NAME='claim_history' THEN
  IF NEW.action IN('EVIDENCE_UPLOADED','EVIDENCE_ACCESSED') THEN RETURN NEW; END IF;
  resource_id:=NEW.claim_id;event_type_value:='claim.transitioned.v1';
  SELECT a.customer_id INTO org FROM claims c JOIN agreements a ON a.id=c.agreement_id WHERE c.id=resource_id;
 ELSE
  resource_id:=NEW.migration_id;event_type_value:='migration.transitioned.v1';
  SELECT customer_id INTO org FROM migration_requests WHERE id=resource_id;
 END IF;
 event_id_value:=gen_random_uuid();
 envelope:=jsonb_build_object('id',event_id_value,'version',1,'organizationId',org,'type',event_type_value,'occurredAt',to_char(NEW.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'data',jsonb_build_object('resourceId',resource_id));
 INSERT INTO webhook_deliveries(endpoint_id,organization_id,event_id,payload) SELECT id,organization_id,event_id_value,envelope FROM webhook_endpoints WHERE organization_id=org AND state='ACTIVE' AND event_type_value=ANY(event_types);
 RETURN NEW;
END $$;
CREATE TRIGGER claim_workflow_delivery AFTER INSERT ON claim_history FOR EACH ROW EXECUTE FUNCTION eb.claim_workflow_webhook();
CREATE TRIGGER migration_workflow_delivery AFTER INSERT ON migration_history FOR EACH ROW EXECUTE FUNCTION eb.claim_workflow_webhook();
REVOKE ALL ON FUNCTION eb.claim_workflow_webhook() FROM PUBLIC;
-- This migration's functions are not invoked until all migrations (including webhook010) are applied.
