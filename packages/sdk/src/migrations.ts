import { z } from 'zod';
import {
  MigrationDeliveryBindingSchema,
  type MigrationSourceCommitment,
  MigrationSourceCommitmentSchema,
  MigrationSourceDescriptorSchema,
  type MigrationSourceInput,
  MigrationSourceInputSchema,
} from '../../domain/src/migration-delivery.ts';

export type {
  MigrationDeliveryGrant,
  MigrationSourceCommitment,
  MigrationSourceInput,
} from '../../domain/src/migration-delivery.ts';

import {
  MigrationAccessSchema,
  type MigrationCommandInput,
  MigrationCommandSchema,
  type MigrationCreateInput,
  MigrationCreateSchema,
  type MigrationPageQuery,
  MigrationPageQuerySchema,
  MigrationPageSchema,
  MigrationProviderPageSchema,
  MigrationViewSchema,
} from '../../domain/src/migration-api.ts';

export type {
  MigrationCommandInput,
  MigrationCreateInput,
  MigrationPageQuery,
  MigrationView,
} from '../../domain/src/migration-api.ts';

function parse<T>(schema: z.ZodType<T>, value: unknown, kind: 'INPUT' | 'RESPONSE'): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`INVALID_MIGRATION_${kind}`);
  return parsed.data;
}
const idPath = (id: string) => `/migrations/${encodeURIComponent(parse(z.uuid(), id, 'INPUT'))}`;
const key = (value: string) => parse(z.string().regex(/^[A-Za-z0-9_.:-]{8,100}$/), value, 'INPUT');
const sameId = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
function boundSource<
  T extends {
    grant: {
      migrationId: string;
      snapshotRecordId: string;
      migrationRevision: number;
      providerRecipient: string;
    };
  },
>(value: T, id: string, input: MigrationSourceInput): T {
  if (
    !sameId(value.grant.migrationId, id) ||
    !sameId(value.grant.snapshotRecordId, input.snapshotId) ||
    value.grant.migrationRevision !== input.expectedRevision ||
    value.grant.providerRecipient !== input.providerRecipient
  )
    throw Error('INVALID_MIGRATION_RESPONSE');
  return value;
}
function boundReceipt<
  T extends {
    id: string;
    grant: { migrationId: string };
    grantDigest: string;
    packageDigest: string | null;
    sourceReceived: boolean;
  },
>(value: T, id: string, bindingId: string, receipt?: MigrationSourceCommitment, received = false): T {
  if (
    !sameId(value.id, bindingId) ||
    !sameId(value.grant.migrationId, id) ||
    (receipt &&
      (value.grantDigest !== receipt.grantDigest || value.packageDigest !== receipt.packageDigest)) ||
    (received && !value.sourceReceived)
  )
    throw Error('INVALID_MIGRATION_RESPONSE');
  return value;
}
function queryString(query: MigrationPageQuery) {
  const parsed = parse(MigrationPageQuerySchema, query, 'INPUT'),
    parameters = new URLSearchParams();
  if (parsed.limit !== undefined) parameters.set('limit', String(parsed.limit));
  if (parsed.cursor) parameters.set('cursor', parsed.cursor);
  return parameters.size ? `?${parameters.toString()}` : '';
}
/** Mutations require a real session with fresh MFA; API scopes do not confer wallet authority. */
export class MigrationOperations {
  constructor(
    private readonly request: (
      path: string,
      init?: { method?: string; body?: unknown; idempotencyKey?: string },
    ) => Promise<unknown>,
  ) {}
  async sourceDescriptor(id: string, body: MigrationSourceInput) {
    return boundSource(
      parse(
        MigrationSourceDescriptorSchema,
        await this.request(`${idPath(id)}/source-descriptor`, {
          method: 'POST',
          body: parse(MigrationSourceInputSchema, body, 'INPUT'),
        }),
        'RESPONSE',
      ),
      id,
      body,
    );
  }
  async bindSource(id: string, body: MigrationSourceInput) {
    return boundSource(
      parse(
        MigrationDeliveryBindingSchema,
        await this.request(`${idPath(id)}/delivery-bindings`, {
          method: 'POST',
          body: parse(MigrationSourceInputSchema, body, 'INPUT'),
        }),
        'RESPONSE',
      ),
      id,
      body,
    );
  }
  private bindingPath(id: string, bindingId: string) {
    return `${idPath(id)}/delivery-bindings/${encodeURIComponent(parse(z.uuid(), bindingId, 'INPUT'))}`;
  }
  async sourceBinding(id: string, bindingId: string) {
    return boundReceipt(
      parse(MigrationDeliveryBindingSchema, await this.request(this.bindingPath(id, bindingId)), 'RESPONSE'),
      id,
      bindingId,
    );
  }
  async commitSourcePackage(id: string, bindingId: string, body: MigrationSourceCommitment) {
    return boundReceipt(
      parse(
        MigrationDeliveryBindingSchema,
        await this.request(`${this.bindingPath(id, bindingId)}/package`, {
          method: 'POST',
          body: parse(MigrationSourceCommitmentSchema, body, 'INPUT'),
        }),
        'RESPONSE',
      ),
      id,
      bindingId,
      body,
    );
  }
  async acknowledgeSource(id: string, bindingId: string, body: MigrationSourceCommitment) {
    return boundReceipt(
      parse(
        MigrationDeliveryBindingSchema,
        await this.request(`${this.bindingPath(id, bindingId)}/received`, {
          method: 'POST',
          body: parse(MigrationSourceCommitmentSchema, body, 'INPUT'),
        }),
        'RESPONSE',
      ),
      id,
      bindingId,
      body,
      true,
    );
  }
  async get(id: string) {
    return parse(MigrationViewSchema, await this.request(idPath(id)), 'RESPONSE');
  }
  async create(body: MigrationCreateInput, idempotencyKey: string) {
    return parse(
      MigrationViewSchema,
      await this.request('/migrations', {
        method: 'POST',
        body: parse(MigrationCreateSchema, body, 'INPUT'),
        idempotencyKey: key(idempotencyKey),
      }),
      'RESPONSE',
    );
  }
  async access(id: string, objectId: string) {
    const path = idPath(id),
      object = parse(z.string().min(1).max(100), objectId, 'INPUT');
    return parse(
      MigrationAccessSchema,
      await this.request(`${path}/access?objectId=${encodeURIComponent(object)}`),
      'RESPONSE',
    );
  }
  async list(query: MigrationPageQuery = {}) {
    return parse(MigrationPageSchema, await this.request(`/migrations${queryString(query)}`), 'RESPONSE');
  }
  async providers(query: MigrationPageQuery = {}) {
    return parse(
      MigrationProviderPageSchema,
      await this.request(`/migration-providers${queryString(query)}`),
      'RESPONSE',
    );
  }
  async command(id: string, body: MigrationCommandInput, idempotencyKey: string) {
    const path = idPath(id);
    return parse(
      MigrationViewSchema,
      await this.request(`${path}/commands`, {
        method: 'POST',
        body: parse(MigrationCommandSchema, body, 'INPUT'),
        idempotencyKey: key(idempotencyKey),
      }),
      'RESPONSE',
    );
  }
}
