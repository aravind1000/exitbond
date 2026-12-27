CREATE FUNCTION eb.recover_jobs() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN
 UPDATE recovery_jobs j SET state='CANCELLED',error_code='REQUESTER_AUTHORITY_REVOKED',lease_until=NULL,updated_at=now() WHERE j.state IN ('QUEUED','RUNNING') AND NOT EXISTS(SELECT 1 FROM agreements a JOIN memberships m ON m.organization_id IN (a.vendor_id,a.customer_id) JOIN users u ON u.id=m.user_id WHERE a.id=j.agreement_id AND m.user_id=j.requested_by AND m.revoked_at IS NULL AND NOT u.disabled AND m.role IN ('vendor_owner','vendor_admin','vendor_operator','customer_owner'));
 UPDATE recovery_jobs SET state=CASE WHEN attempts>=3 THEN 'FAILED' ELSE 'QUEUED' END,error_code='WORKER_LEASE_EXPIRED',lease_until=NULL,updated_at=now() WHERE state='RUNNING' AND lease_until<now();
END $$;
REVOKE ALL ON FUNCTION eb.recover_jobs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.recover_jobs() TO exitbond_worker;
