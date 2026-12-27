ALTER ROLE exitbond_app SET timezone='UTC';
ALTER ROLE exitbond_worker SET timezone='UTC';
CREATE FUNCTION eb.relationship_parties() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN IF NOT EXISTS(SELECT 1 FROM organizations WHERE id=NEW.vendor_id AND kind='VENDOR') OR NOT EXISTS(SELECT 1 FROM organizations WHERE id=NEW.customer_id AND kind='CUSTOMER') THEN RAISE EXCEPTION 'Expected distinct vendor and customer organizations'; END IF; RETURN NEW; END $$;
CREATE TRIGGER relationship_parties BEFORE INSERT ON relationships FOR EACH ROW EXECUTE FUNCTION eb.relationship_parties();
CREATE FUNCTION eb.acceptance_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN IF NEW.acceptance='ACCEPTED' AND (SELECT count(*) FROM acceptances WHERE agreement_id=NEW.id AND terms_digest=NEW.terms_digest)<>2 THEN RAISE EXCEPTION 'Both exact-version party acceptances required'; END IF; RETURN NEW; END $$;
CREATE TRIGGER acceptance_guard BEFORE UPDATE ON agreements FOR EACH ROW EXECUTE FUNCTION eb.acceptance_guard();
REVOKE ALL ON FUNCTION eb.relationship_parties(),eb.acceptance_guard() FROM PUBLIC;
