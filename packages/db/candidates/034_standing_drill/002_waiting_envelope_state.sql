-- Forward correction of retained candidate c92bb67c... after actual scheduler test23514.
-- The envelope-wait state is durable accepted work, never a generic consumer success.
ALTER TABLE recovery_drill_jobs DROP CONSTRAINT recovery_drill_jobs_state_check;
ALTER TABLE recovery_drill_jobs ADD CONSTRAINT recovery_drill_jobs_state_check
 CHECK(state IN('QUEUED','WAITING_DEPENDENCY','RUNNING','SUCCEEDED','FAILED','BLOCKED','CANCELLED'));
