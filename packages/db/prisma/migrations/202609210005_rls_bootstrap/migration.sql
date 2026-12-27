CREATE FUNCTION eb.unclaimed_organization(org uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$ SELECT NOT EXISTS(SELECT 1 FROM memberships WHERE organization_id=org) $$;
REVOKE ALL ON FUNCTION eb.unclaimed_organization(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.unclaimed_organization(uuid) TO exitbond_app,exitbond_worker;
DROP POLICY organizations_read ON organizations;
CREATE POLICY organizations_read ON organizations FOR SELECT USING(eb.member(id) OR (created_by=eb.user_id() AND eb.unclaimed_organization(id)));
