-- STABLE support_access() reads an existing case. INSERT RETURNING needs equivalent row-local checks for the new row.
ALTER POLICY case_read ON support_cases USING((submitted_by=eb.user_id() AND (organization_id IS NULL OR eb.member(organization_id))) OR eb.role(organization_id) IN('vendor_owner','customer_owner') OR eb.support_access(id));
