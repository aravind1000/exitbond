-- Expand-only hardening; migration004 is already applied and remains immutable.
CREATE OR REPLACE FUNCTION eb.valid_reserve(value jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path=public,pg_temp AS $$
DECLARE item record; total numeric:=0; funded numeric; parsed numeric;
BEGIN
 IF value IS NULL OR jsonb_typeof(value)<>'object' THEN RETURN false; END IF;
 IF (SELECT count(*) FROM jsonb_object_keys(value))<>7 THEN RETURN false; END IF;
 FOR item IN SELECT * FROM jsonb_each(value) LOOP
  IF item.key NOT IN ('funded','availableLocked','claimEncumbered','payoutCredits','refundCredits','paid','refunded') OR jsonb_typeof(item.value)<>'string' OR (item.value#>>'{}') !~ '^(0|[1-9][0-9]{0,77})$' THEN RETURN false; END IF;
  parsed:=(item.value#>>'{}')::numeric;
  IF parsed>115792089237316195423570985008687907853269984665640564039457584007913129639935 THEN RETURN false; END IF;
  IF item.key='funded' THEN funded:=parsed; ELSE total:=total+parsed; END IF;
 END LOOP;
 RETURN coalesce(funded=total,false);
END $$;
CREATE OR REPLACE FUNCTION eb.journal_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE total numeric:=0; posting jsonb; units numeric; account text;
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Append-only journal'; END IF;
 IF NEW.postings IS NULL OR jsonb_typeof(NEW.postings)<>'array' OR jsonb_array_length(NEW.postings)<2 OR jsonb_array_length(NEW.postings)>100 THEN RAISE EXCEPTION 'Invalid postings'; END IF;
 IF jsonb_typeof(NEW.asset)<>'object' OR coalesce(NEW.asset->>'symbol','') !~ '^[A-Z0-9]{2,12}$' OR coalesce(NEW.asset->>'decimals','') !~ '^([0-9]|[12][0-9]|3[0-6])$' THEN RAISE EXCEPTION 'Invalid journal asset'; END IF;
 IF NEW.domain='CUSTOMER_RESERVE' AND (coalesce(NEW.asset->>'chainId','') !~ '^[1-9][0-9]*$' OR coalesce(NEW.asset->>'tokenAddress','') !~ '^0x[0-9a-fA-F]{40}$') THEN RAISE EXCEPTION 'Missing reserve asset network'; END IF;
 FOR posting IN SELECT * FROM jsonb_array_elements(NEW.postings) LOOP
  IF jsonb_typeof(posting)<>'object' OR coalesce(jsonb_typeof(posting->'units'),'')<>'string' OR coalesce(jsonb_typeof(posting->'account'),'')<>'string' OR coalesce(posting->>'units','') !~ '^-?[1-9][0-9]{0,77}$' THEN RAISE EXCEPTION 'Invalid posting fields'; END IF;
  account:=posting->>'account';units:=(posting->>'units')::numeric;
  IF abs(units)>115792089237316195423570985008687907853269984665640564039457584007913129639935 OR account !~ '^[a-z][a-z0-9_:-]{1,127}$' OR account NOT LIKE (CASE WHEN NEW.domain='CUSTOMER_RESERVE' THEN 'reserve:%' ELSE 'platform:%' END) THEN RAISE EXCEPTION 'Invalid posting units or domain'; END IF;
  total:=total+units;
 END LOOP;
 IF total<>0 THEN RAISE EXCEPTION 'Unbalanced journal'; END IF;
 RETURN NEW;
END $$;
