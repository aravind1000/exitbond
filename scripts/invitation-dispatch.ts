import { dispatchInvitationDeliveries } from '../apps/worker/src/invitation-worker.ts';
import { assertApplicationRole, createDatabase } from '../packages/db/src/client.ts';
import { projectLocalCredentialVault } from '../packages/integrations/src/credential-vault.ts';
import { mailpitInvitationSender } from '../packages/integrations/src/invitation-mail.ts';

if (process.env.APP_ENV !== 'development' || !process.env.WORKER_DATABASE_URL)
  throw new Error(
    'Explicit development mode and worker database required. Production provider approvals remain blocked.',
  );
const db = createDatabase(process.env.WORKER_DATABASE_URL);
try {
  await assertApplicationRole(db);
  console.log(
    JSON.stringify(
      await dispatchInvitationDeliveries(
        db,
        await projectLocalCredentialVault('development'),
        mailpitInvitationSender('development'),
      ),
    ),
  );
} finally {
  await db.$disconnect();
}
