/** Explicit opt-in. Earlier55438/55440 databases are retained, never silently redirected or upgraded. */
export function localProfile(name) {
  if (name !== 'validation' && name !== 'release035')
    throw new Error(
      'Select release035 explicitly for current source, or validation for preserved033 evidence. No database is redirected or migrated by profile selection.',
    );
  const target =
    name === 'release035'
      ? '127.0.0.1:55444/exitbond_release035_validation'
      : '127.0.0.1:55440/exitbond_validation';
  return {
    EXITBOND_LOCAL_PROFILE: name,
    APP_ENV: 'development',
    DATABASE_URL: `postgresql://exitbond_app@${target}`,
    DATABASE_ADMIN_URL: `postgresql://exitbond_migrator@${target}`,
    WORKER_DATABASE_URL: `postgresql://exitbond_worker@${target}`,
    TEST_DATABASE_URL: `postgresql://exitbond_app@${target}`,
    TEST_DATABASE_ADMIN_URL: `postgresql://exitbond_migrator@${target}`,
    TEST_WORKER_DATABASE_URL: `postgresql://exitbond_worker@${target}`,
    MIGRATE_THROUGH: name === 'release035' ? '202609210035_financial_public' : '202609210033_oidc_assurance',
    EXITBOND_FIXTURE_PROFILE: 'lts',
    CONNECTION_PROFILES_FILE: 'infra/local/connection-profiles-validation.json',
  };
}
