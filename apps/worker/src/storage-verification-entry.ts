import { createDatabase } from '../../../packages/db/src/client.ts';
import {
  CustomerStorage,
  type StoragePurpose,
  StorageVerificationProbeSchema,
} from '../../../packages/integrations/src/customer-storage.ts';
import {
  assertStorageNetworkPolicy,
  storageNetworkPolicy,
} from '../../../packages/integrations/src/storage-network-policy.ts';
import { runStorageInspection } from './storage-inspection.ts';
import { runStorageVerification } from './storage-verification-worker.ts';

const purpose = process.env.STORAGE_VERIFICATION_PURPOSE;
if (
  !purpose ||
  !['export', 'restore', 'maintenance'].includes(purpose) ||
  !process.env.STORAGE_VERIFICATION_DATABASE_URL
)
  throw new Error('An explicit purpose and its dedicated database credential are required');
if (!['staging', 'production'].includes(process.env.APP_ENV ?? ''))
  throw new Error('Real AWS verification entry requires explicit staging or production configuration');
const policy = storageNetworkPolicy();
const db = createDatabase(process.env.STORAGE_VERIFICATION_DATABASE_URL);
try {
  const result = await runStorageVerification(
    db,
    purpose as StoragePurpose,
    async (config, action, probe) => {
      assertStorageNetworkPolicy(config, policy);
      const storage = new CustomerStorage(config, { purpose: action });
      return storage.verify(action, probe == null ? undefined : StorageVerificationProbeSchema.parse(probe));
    },
  );
  console.log(JSON.stringify({ event: 'storage.verification', ...result }));
  if (purpose === 'restore')
    console.log(JSON.stringify({ event: 'storage.inspection', ...(await runStorageInspection(db)) }));
} finally {
  await db.$disconnect();
}
