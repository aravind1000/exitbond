import { readFile, writeFile } from 'node:fs/promises';
import { generateIdentity, identityToRecipient, sha256 } from '../../packages/crypto/src/recovery-package.js';
import type { RecoveryScope } from '../../packages/integrations/src/bookstack.js';

const requiredToken = (principal: string): string => {
  const value = credentials.tokens[principal];
  if (!value) throw new Error('FIXTURE_TOKEN_REQUIRED');
  return value;
};
const profile = process.env.EXITBOND_FIXTURE_PROFILE ?? 'legacy';
if (!['legacy', 'lts'].includes(profile)) throw new Error('UNKNOWN_FIXTURE_PROFILE');
const baseUrl = profile === 'lts' ? 'http://127.0.0.1:6876' : 'http://127.0.0.1:6875';
const directory = new URL(profile === 'lts' ? './generated/lts/' : './generated/', import.meta.url);
if (process.env.EXITBOND_FIXTURE !== '1') throw new Error('EXPLICIT_LOCAL_FIXTURE_MODE_REQUIRED');
const credentials = JSON.parse(await readFile(new URL('credentials.json', directory), 'utf8')) as {
  tokens: Record<string, string>;
  roles: Record<string, number>;
};
const output = new URL('export-config.json', directory);
try {
  await readFile(output);
  throw new Error('FIXTURE_ALREADY_SEEDED');
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}
async function api(path: string, method = 'GET', data?: unknown): Promise<Record<string, unknown>> {
  const isForm = data instanceof FormData;
  const response = await fetch(`${baseUrl}/api/${path}`, {
    method,
    headers: {
      Authorization: `Token ${credentials.tokens.vendor}`,
      ...(data && !isForm ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(data ? { body: isForm ? data : JSON.stringify(data) } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`FIXTURE_API_${response.status}`);
  return response.status === 204 ? {} : ((await response.json()) as Record<string, unknown>);
}
const system = await api('system');
if (system.version !== 'v26.05.5') throw new Error('PINNED_SOURCE_VERSION_MISMATCH');
if ((await api('books?count=1')).total !== 0) throw new Error('EMPTY_FIXTURE_REQUIRED');
const permission = (principals: string[]) => ({
  role_permissions: Object.entries(credentials.roles).map(([principal, role_id]) => ({
    role_id,
    view: principals.includes(principal),
    create: false,
    update: false,
    delete: false,
  })),
  fallback_permissions: { inheriting: false, view: false, create: false, update: false, delete: false },
});
const book = await api('books', 'POST', {
  name: 'ExitBond customer A fixture',
  description: 'LOCAL FIXTURE ONLY',
});
const other = await api('books', 'POST', { name: 'Customer B isolated secrets' });
await api(`content-permissions/book/${book.id}`, 'PUT', permission(['customer', 'restricted']));
await api(`content-permissions/book/${other.id}`, 'PUT', permission(['outsider']));
const otherPage = await api('pages', 'POST', {
  book_id: other.id,
  name: 'Customer B forbidden',
  html: '<p>FOREIGN_CUSTOMER_SECRET</p>',
});
const chapter = await api('chapters', 'POST', { book_id: book.id, name: 'Continuity procedures' });
const pages: number[] = [];
const mappings: Record<string, string[]> = {
  [`book:${book.id}`]: ['customer', 'restricted'],
  [`chapter:${chapter.id}`]: ['customer', 'restricted'],
};
for (let index = 0; index < 105; index++) {
  const page = await api('pages', 'POST', {
    chapter_id: chapter.id,
    name: `Procedure ${index}`,
    html: `<h1>Procedure ${index}</h1><p>continuity-needle-${index}</p>`,
  });
  const id = Number(page.id);
  pages.push(id);
  mappings[`page:${id}`] = index === 1 ? ['restricted'] : ['customer', 'restricted'];
  if (index === 1) await api(`content-permissions/page/${id}`, 'PUT', permission(['restricted']));
}
const deleted = await api('pages', 'POST', {
  book_id: book.id,
  name: 'Deleted source content',
  html: '<p>This record must not become a live recovered page.</p>',
});
await api(`pages/${deleted.id}`, 'DELETE');
await api(`pages/${pages[2]}`, 'PUT', { html: '<p>Changed before observation: current-content-needle</p>' });
const attachmentForm = new FormData();
attachmentForm.set('name', 'Customer binary evidence');
attachmentForm.set('uploaded_to', String(pages[0]));
attachmentForm.set('file', new Blob([new Uint8Array([0, 1, 2, 3, 255])]), 'evidence.bin');
const attachment = await api('attachments', 'POST', attachmentForm);
mappings[`attachment:${attachment.id}`] = ['customer', 'restricted'];
const imageForm = new FormData();
imageForm.set('type', 'gallery');
imageForm.set('uploaded_to', String(pages[0]));
imageForm.set(
  'image',
  new Blob(
    [
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOZkAAAAASUVORK5CYII=',
        'base64',
      ),
    ],
    { type: 'image/png' },
  ),
  'pixel.png',
);
const image = await api('image-gallery', 'POST', imageForm);
mappings[`image:${image.id}`] = ['customer', 'restricted'];
await api(`pages/${pages[0]}`, 'PUT', {
  html: `<p>continuity-needle-0</p><img src="${image.url}" alt="Fixture pixel">`,
});
const identity = await generateIdentity();
const recipient = await identityToRecipient(identity);
const scope: RecoveryScope = {
  agreementId: 'fixture-agreement-a',
  customerOrganizationId: 'fixture-customer-a',
  version: 1,
  bookIds: [Number(book.id)],
  pageIds: pages,
  requiredObjectIds: Object.keys(mappings),
  mappings,
  probes: ['customer', 'restricted', 'outsider'].map((principal) => ({
    principal,
    token: requiredToken(principal),
  })),
  recipientFingerprints: [sha256(recipient)],
  expiresAt: new Date(Date.now() + 86400_000).toISOString(),
};
await writeFile(new URL('customer.identity.txt', directory), `${identity}\n`, { flag: 'wx', mode: 0o600 });
await writeFile(
  output,
  JSON.stringify(
    {
      baseUrl,
      token: credentials.tokens.vendor,
      privateNetwork: { exactOrigin: baseUrl, addresses: ['127.0.0.1'] },
      recipients: [recipient],
      scope,
    },
    null,
    2,
  ),
  { flag: 'wx', mode: 0o600 },
);
await writeFile(
  new URL('fixture-observations.json', directory),
  JSON.stringify({
    sourceVersion: system.version,
    bookId: book.id,
    selectedPages: pages.length,
    restrictedPageId: pages[1],
    otherCustomerPageId: otherPage.id,
    deletedPageId: deleted.id,
    changedPageId: pages[2],
    binaryAttachmentId: attachment.id,
    imageId: image.id,
  }),
  { flag: 'wx', mode: 0o600 },
);
console.log(
  JSON.stringify({
    status: 'REAL_FIXTURE_SEEDED',
    sourceVersion: system.version,
    selectedPages: pages.length,
    note: 'Configuration and customer key written to protected generated files. Source export/access tests remain required.',
  }),
);
