-- Direct insertion of immutable reconciliation evidence invokes this pure CHECK predicate.
-- This grants no financial mutation, deployment registration, or bypass privilege.
GRANT EXECUTE ON FUNCTION eb.valid_reserve(jsonb) TO exitbond_finance;
