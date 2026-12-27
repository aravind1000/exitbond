import pg from 'pg';
import { z } from 'zod';
import { StripeBilling } from './billing.ts';
import { BillingCommandProcessor } from './billing-commands.ts';
import { PostgresBillingInbox } from './billing-postgres.ts';

const plans = z
  .array(
    z
      .object({
        id: z.string().min(1).max(80),
        stripePriceId: z.string().regex(/^price_\w+$/),
        trialDays: z.number().int().min(0).max(365),
        enabled: z.boolean(),
      })
      .strict(),
  )
  .min(1)
  .max(30);
export async function runtimeBilling(env: NodeJS.ProcessEnv = process.env) {
  if (!env.STRIPE_SECRET_KEY) {
    if (env.STRIPE_MODE || env.STRIPE_WEBHOOK_SECRET || env.BILLING_DATABASE_URL)
      throw new Error('INCOMPLETE_BILLING_CONFIGURATION');
    return undefined;
  }
  const mode = z.enum(['test', 'live']).parse(env.STRIPE_MODE);
  const automaticTax = z.enum(['true', 'false']).parse(env.STRIPE_AUTOMATIC_TAX) === 'true';
  const proration = z.enum(['create_prorations', 'always_invoice', 'none']).parse(env.STRIPE_PRORATION);
  if (!env.BILLING_DATABASE_URL || !env.STRIPE_WEBHOOK_SECRET || !env.WEB_ORIGIN || !env.STRIPE_PLANS_JSON)
    throw new Error('INCOMPLETE_BILLING_CONFIGURATION');
  const adapter = new StripeBilling({
    apiKey: env.STRIPE_SECRET_KEY,
    mode,
    webhookSecrets: [
      env.STRIPE_WEBHOOK_SECRET,
      ...(env.STRIPE_PREVIOUS_WEBHOOK_SECRET ? [env.STRIPE_PREVIOUS_WEBHOOK_SECRET] : []),
    ],
    publicOrigin: env.WEB_ORIGIN,
    merchantApprovalReference: env.STRIPE_MERCHANT_APPROVAL_REFERENCE,
    automaticTax,
    proration,
    plans: plans.parse(JSON.parse(env.STRIPE_PLANS_JSON)),
  });
  const pool = new pg.Pool({
    connectionString: env.BILLING_DATABASE_URL,
    max: 4,
    connectionTimeoutMillis: 5000,
    application_name: 'exitbond-billing',
  });
  try {
    const role = (
      await pool.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
        'SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
      )
    ).rows[0];
    if (role?.rolname !== 'exitbond_billing' || role.rolsuper || role.rolbypassrls)
      throw new Error('DEDICATED_BILLING_ROLE_REQUIRED');
    return {
      adapter,
      inbox: new PostgresBillingInbox(pool),
      processor: new BillingCommandProcessor(pool, adapter),
      close: () => pool.end(),
    };
  } catch (error) {
    await pool.end();
    throw error;
  }
}
