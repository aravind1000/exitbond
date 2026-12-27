import { defineConfig } from 'prisma/config';
import { requireMigrationDatabaseUrl } from './src/configuration.ts';
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: requireMigrationDatabaseUrl(),
  },
});
