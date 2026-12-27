export function localProfile(name: string | undefined): {
  EXITBOND_LOCAL_PROFILE: string;
  APP_ENV: string;
  DATABASE_URL: string;
  DATABASE_ADMIN_URL: string;
  WORKER_DATABASE_URL: string;
  TEST_DATABASE_URL: string;
  TEST_DATABASE_ADMIN_URL: string;
  TEST_WORKER_DATABASE_URL: string;
  MIGRATE_THROUGH: string;
  EXITBOND_FIXTURE_PROFILE: string;
  CONNECTION_PROFILES_FILE: string;
};
