type StripeMetadata = Record<string, string | number | null>;
type SubscriptionFields = {
  metadata?: StripeMetadata;
  trial_end?: unknown;
  trial_period_days?: unknown;
};

export type StripeCheckoutParams = {
  mode?: string;
  client_reference_id?: string;
  metadata?: StripeMetadata;
  // Stripe declares an interface without an index signature. Inline objects
  // can also contain only fields we don't read, such as description.
  subscription_data?: SubscriptionFields | (SubscriptionFields & Record<string, unknown>);
};

export function applyCommishStripeMetadata<T extends StripeCheckoutParams>(
  params: T,
  attribution: string | null,
): T {
  if (!attribution) return params;
  return {
    ...params,
    metadata: { ...params.metadata, commish_attribution: attribution },
    ...(params.mode === "subscription"
      ? {
          subscription_data: {
            ...params.subscription_data,
            metadata: {
              ...params.subscription_data?.metadata,
              commish_attribution: attribution,
              ...(params.client_reference_id
                ? { commish_customer_id: params.client_reference_id }
                : {}),
            },
          },
        }
      : {}),
  };
}
