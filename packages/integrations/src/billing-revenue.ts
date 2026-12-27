import type Stripe from 'stripe';
import { stripeSubscriptionRevenue } from './stripe-subscription-revenue.ts';

/** Compatibility entry for the interrupted adapter draft; one validated mapping implementation. */
export function stripeRevenueInput(
  subscription: Stripe.Subscription,
  items: readonly Stripe.SubscriptionItem[],
  options: {
    organizationId: string;
    customerId: string;
    mode: 'TEST' | 'LIVE';
    observedAt: string;
    sourceEventId: string;
    itemsComplete: boolean;
  },
) {
  return stripeSubscriptionRevenue(subscription, items, {
    ...options,
    mode: options.mode === 'LIVE' ? 'live' : 'test',
    sourceEventId: /^evt_[A-Za-z0-9_-]+$/.test(options.sourceEventId) ? options.sourceEventId : null,
  });
}
