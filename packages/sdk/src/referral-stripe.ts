// What the referral helpers read from the app's own Stripe account. An app passes the
// client it already has, of any version, so each type here names only the parts in use.

export type Fields = Record<string, unknown>;
type Listed = Promise<{ data: unknown[]; has_more?: boolean }>;
export type StripeReader = {
  invoices: { retrieve(id: string): Promise<unknown> };
  charges?: { retrieve(id: string): Promise<unknown> };
  customers?: {
    retrieve(id: string): Promise<unknown>;
    list(params: never): Listed;
    listPaymentMethods(id: string, params: never): Listed;
  };
  invoicePayments?: { list(params: never): Listed };
  paymentIntents?: { retrieve(id: string, params: never): Promise<unknown> };
  subscriptions?: { list(params: never): Listed; search?(params: never): Listed };
};
/** How Stripe knows one of the app's people. The customer ID wins over the address. */
export type ReferralStripePerson = {
  customerId?: string | null;
  email?: string | null;
};

/** Never carries the key, or anything a server said beyond its error code. */
export class ReferralsError extends Error {
  constructor(
    readonly code: string,
    readonly status = 0,
    readonly requestId?: string,
  ) {
    super(`Commish referrals: ${code}`);
    this.name = "ReferralsError";
  }
}

export const record = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const fields = (value: unknown): Fields => (record(value) ? value : {});
export const idOf = (value: unknown): string | null =>
  typeof value === "string"
    ? value
    : record(value) && typeof value.id === "string"
      ? value.id
      : null;
export async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ReferralsError("timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
/** The part of the client a step needs, or an error that says it is missing. */
function part<K extends keyof StripeReader>(stripe: StripeReader, name: K) {
  const found = stripe[name];
  if (!found) throw new ReferralsError("stripe_client_required");
  return found as NonNullable<StripeReader[K]>;
}

/** Every item of a list in Stripe, or an error when there are too many to read. */
export async function* allOf(what: string, list: (page: never) => Listed): AsyncGenerator<Fields> {
  let after: string | null = null;
  for (let pages = 0; pages < 50; pages += 1) {
    const page = { limit: 100, ...(after ? { starting_after: after } : {}) };
    const { data, has_more } = await list(page as never);
    yield* data.map(fields);
    if (!has_more) return;
    after = idOf(data.at(-1));
    if (!after) throw new ReferralsError("invalid_response");
  }
  throw new ReferralsError(`too_many_${what}`);
}

/** Someone may share an address with a few customers, and nobody with more than this. */
const mostCustomers = 20;
/** Every customer in Stripe who could be this person: one by ID, or all with their address. */
export async function customersOf(
  { customerId, email }: ReferralStripePerson,
  stripe: StripeReader,
): Promise<string[]> {
  const customers = part(stripe, "customers");
  if (customerId) {
    try {
      const customer = fields(await customers.retrieve(customerId));
      return customer.deleted === true ? [] : [customerId];
    } catch (error) {
      if (fields(error).code === "resource_missing") return [];
      throw error;
    }
  }
  // Stripe compares addresses letter for letter, and not every app keeps the capitals.
  for (const address of new Set([email?.trim(), email?.trim().toLowerCase()])) {
    if (!address) continue;
    const { data, has_more } = await customers.list({
      email: address,
      limit: mostCustomers,
    } as never);
    if (has_more) return [];
    const ids = data.flatMap((customer) => idOf(customer) ?? []);
    if (ids.length) return ids;
  }
  return [];
}

/** A subscription that goes on: it runs, collects payment and has no end. */
const goesOn = (item: unknown) => {
  const { status, cancel_at, cancel_at_period_end, pause_collection } = fields(item);
  return (
    (status === "active" || status === "trialing") &&
    !cancel_at &&
    !cancel_at_period_end &&
    !pause_collection
  );
};
export async function subscriptionsOf(customer: string, stripe: StripeReader): Promise<Fields[]> {
  const subscriptions = part(stripe, "subscriptions");
  const found: Fields[] = [];
  // One that goes on can stand behind any number that end.
  for await (const item of allOf("subscriptions", (page) =>
    subscriptions.list({ customer, ...(page as Fields) } as never),
  ))
    if (goesOn(item)) found.push(item);
  return found;
}

/**
 * Which of these customers is the person. The only one, or the only one with a
 * subscription that goes on. Null otherwise, because a guess could reach a stranger.
 */
export async function pickCustomer(
  customers: string[],
  stripe: StripeReader,
): Promise<string | null> {
  if (customers.length < 2) return customers[0] ?? null;
  const found = await Promise.all(customers.map((id) => subscriptionsOf(id, stripe)));
  const subscribed = customers.filter((_, i) => found[i]?.length);
  return subscribed.length === 1 ? (subscribed[0] ?? null) : null;
}

/** Every charge that paid an invoice, in current and older Stripe versions. */
export async function chargesFor(invoice: Fields, stripe: StripeReader): Promise<Fields[]> {
  const id = idOf(invoice);
  if (!id) return [];
  if (!stripe.invoicePayments) {
    // The event can be of another version than the client, so the client is asked.
    const own = invoice.charge ? invoice : fields(await stripe.invoices.retrieve(id));
    if (own.charge === undefined) throw new ReferralsError("stripe_client_required");
    const charge = idOf(own.charge);
    return charge ? [fields(await part(stripe, "charges").retrieve(charge))] : [];
  }
  const { data } = await stripe.invoicePayments.list({
    invoice: id,
    status: "paid",
    limit: 100,
  } as never);
  const charges = await Promise.all(
    data.map(async (item) => {
      const payment = fields(fields(item).payment);
      const intent = idOf(payment.payment_intent);
      const charge = intent
        ? fields(
            await part(stripe, "paymentIntents").retrieve(intent, {
              expand: ["latest_charge"],
            } as never),
          ).latest_charge
        : payment.charge;
      if (record(charge)) return charge;
      const named = idOf(charge);
      return named ? fields(await part(stripe, "charges").retrieve(named)) : null;
    }),
  );
  return charges.filter((charge) => charge !== null);
}

const fingerprint = (card: unknown): string[] => {
  const value = fields(card).fingerprint;
  return typeof value === "string" && value ? [value] : [];
};
/**
 * Whether one of a customer's saved cards paid this invoice. Stripe gives a card number
 * the same fingerprint for every customer of an account. Null when either has no card, or
 * the customer has more cards than one answer holds and it isn't among those.
 */
export async function paidWithCardOf(
  customer: string,
  invoice: Fields,
  stripe: StripeReader,
): Promise<boolean | null> {
  const [charges, methods] = await Promise.all([
    chargesFor(invoice, stripe),
    part(stripe, "customers").listPaymentMethods(customer, { type: "card", limit: 100 } as never),
  ]);
  const paid = charges.flatMap(({ payment_method_details }) =>
    fingerprint(fields(payment_method_details).card),
  );
  const saved = methods.data.flatMap((method) => fingerprint(fields(method).card));
  if (!paid.length || !saved.length) return null;
  return paid.some((card) => saved.includes(card)) || (methods.has_more ? null : false);
}
