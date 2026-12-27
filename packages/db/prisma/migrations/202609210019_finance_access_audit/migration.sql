CREATE TABLE finance_access_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,agreement_id uuid NOT NULL REFERENCES agreements(id),user_id uuid NOT NULL REFERENCES users(id),action text NOT NULL CHECK(action IN('SUMMARY','LEDGER','EVENTS')),request_id text NOT NULL CHECK(length(request_id)<=200),occurred_at timestamptz NOT NULL DEFAULT clock_timestamp());
ALTER TABLE finance_access_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY finance_access_history ON finance_access_events FOR SELECT TO exitbond_app USING(eb.finance_access(agreement_id));
GRANT SELECT ON finance_access_events TO exitbond_app;
CREATE FUNCTION eb.record_finance_access(target uuid,action_value text,request_value text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$ BEGIN IF NOT eb.finance_access(target) THEN RAISE EXCEPTION 'Financial access denied';END IF;INSERT INTO finance_access_events(agreement_id,user_id,action,request_id) VALUES(target,eb.user_id(),action_value,request_value);END $$;
REVOKE ALL ON FUNCTION eb.record_finance_access(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eb.record_finance_access(uuid,text,text) TO exitbond_app;
