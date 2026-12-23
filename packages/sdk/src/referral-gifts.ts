// Giving rewards: credit on a customer's Stripe balance, or a function of the app's own.
import {
  allOf,
  chargeOfIntent,
  chargesFor,
  customersOf,
  type Fields,
  fields,
  idOf,
  moneyOf,
  paidAt,
  part,
  pickCustomer,
  type ReferralStripePerson,
  ReferralsError,
  type StripeReader,
  subscriptionsOf,
} from "./referral-stripe.js";

/** A reward the app hands over itself, because it isn't money or time in Stripe. */
export type ReferralGift = {
  /** The same reward always has the same ID. Give each ID once. */
  giftId: string;
  /** The app's own ID of who gets it. */
  personId: string;
  kind: "credits" | "gigabytes" | "seats" | "other";
  amount: number;
  /** Only `other` has a name of its own. */
  unitName: string | null;
};
/** What an app that hands over rewards itself does for each. */
export type OwnRewards = {
  /** True once the person has it. It can be asked again with the same `giftId`. */
  giveReward?: (gift: ReferralGift) => Promise<boolean>;
  /** Whether that was done before, from the record `giveReward` keeps. */
  rewardGiven?: (giftId: string) => Promise<boolean>;
};
export type Claimed = Fields & { giftId: string; personId: string; amount: number };
export type GiftOutcome =
  | { status: "given" | "refunded" }
  | {
      status: "later";
      reason: "no_subscription" | "customer_not_found" | "currency" | "not_set_up";
    };
/** What to add to a balance, in the smallest unit of its currency. */
type Credit = { amount: number; currency: string };
const later = (reason: (GiftOutcome & { status: "later" })["reason"]): GiftOutcome => ({
  status: "later",
  reason,
});

/** The made-up customer of “commish add referrals”. Nobody can get what they earn. */
export const TEST_CUSTOMER = "commish-test-theo";
/** On each credit, so one that was given is found again however long ago that was. */
export const GIFT_METADATA = "commish_gift";
const ownKinds = ["credits", "gigabytes", "seats", "other"];

/** A gift this can act on. Anything else is left alone and answered as failed. */
export function checkedGift(gift: Fields): Claimed {
  const { personId, amount, kind } = gift;
  const valid =
    typeof personId === "string" &&
    Number.isSafeInteger(amount) &&
    Number(amount) > 0 &&
    // A friend's months and dollars are given at checkout, so here they'd be given twice.
    (ownKinds.includes(kind as string) ||
      (gift.for === "customer" && (kind === "months" || kind === "dollars")));
  if (!valid) throw new ReferralsError("invalid_gift");
  return gift as Claimed;
}

/** Every charge of a payment, by the ID it was reported with. */
async function chargesOf(payment: string, stripe: StripeReader): Promise<Fields[]> {
  if (payment.startsWith("in_"))
    return chargesFor(fields(await stripe.invoices.retrieve(payment)), stripe);
  if (/^(?:ch|py)_/.test(payment)) return [fields(await part(stripe, "charges").retrieve(payment))];
  if (!payment.startsWith("pi_")) throw new ReferralsError("payment_unknown");
  const charge = await chargeOfIntent(payment, stripe);
  return charge ? [charge] : [];
}

/**
 * Whether one of these customers already has this credit. Stripe forgets an idempotency
 * key after a day, and a gift can be handed out again much later.
 */
async function alreadyGiven(giftId: string, customers: string[], stripe: StripeReader) {
  for (const customer of customers) {
    const entries = allOf("balance_transactions", (page) =>
      part(stripe, "customers").listBalanceTransactions(customer, page),
    );
    // Too many to read is an error: an unread entry could be the credit.
    for await (const { metadata } of entries)
      if (fields(metadata)[GIFT_METADATA] === giftId) return true;
  }
  return false;
}

/** The credit these dollars are to this customer, or why it has to wait. */
async function dollarsFor(
  dollars: number,
  customer: string,
  stripe: StripeReader,
): Promise<Credit | GiftOutcome> {
  const currencies = (await subscriptionsOf(customer, stripe)).map(({ currency }) => currency);
  if (!currencies.length)
    // The first credit decides the currency of a customer who has none yet, and that
    // could stand in the way of a later sale. So they get it once they subscribe.
    currencies.push(
      fields(await part(stripe, "customers").retrieve(customer)).currency ?? undefined,
    );
  if (currencies.includes("usd")) return { amount: dollars * 100, currency: "usd" };
  return later(currencies[0] === undefined ? "no_subscription" : "currency");
}

/**
 * Gives one gift, or says why not yet. It can stop at any point and run again: what was
 * given is found first, before a later refund could make it look as if nothing was. Two
 * at the same moment share an idempotency key.
 */
export async function giveGift(
  gift: Claimed,
  {
    stripe,
    findPerson,
    giveReward,
    rewardGiven,
  }: OwnRewards & {
    stripe: StripeReader | undefined;
    findPerson?: (id: string) => Promise<ReferralStripePerson | null>;
  },
): Promise<GiftOutcome> {
  const { giftId, personId, kind, amount, paymentId } = gift;
  const client = () => {
    if (!stripe) throw new ReferralsError("stripe_client_required");
    return stripe;
  };
  const inStripe = kind === "months" || kind === "dollars";
  const person = inStripe ? await findPerson?.(personId) : null;
  const customers = person ? await customersOf(person, client()) : [];
  const before = inStripe
    ? await alreadyGiven(giftId, customers, client())
    : (await rewardGiven?.(giftId)) === true;
  if (before) return { status: "given" };
  if (gift.for === "customer" && typeof paymentId === "string") {
    const money = await moneyOf(await chargesOf(paymentId, client()), client());
    if (money === "returned") return { status: "refunded" };
    if (money === "disputed") throw new ReferralsError("dispute_open");
  }
  if (!inStripe) {
    const given = await giveReward?.({
      giftId,
      personId,
      kind: kind as ReferralGift["kind"],
      amount,
      unitName: typeof gift.unitName === "string" ? gift.unitName : null,
    });
    return given === true ? { status: "given" } : later("not_set_up");
  }
  if (kind === "months") throw new ReferralsError("months");
  const customer = await pickCustomer(customers, client());
  if (!customer) return later("customer_not_found");
  const credit = await dollarsFor(amount, customer, client());
  if ("status" in credit) return credit;
  const what = `$${amount}`;
  await part(client(), "customers").createBalanceTransaction(
    customer,
    {
      // Below zero is money the customer has to spend.
      amount: -credit.amount,
      currency: credit.currency,
      description: `Referral reward: ${what}`,
      metadata: { [GIFT_METADATA]: giftId, commish_reward: `${what} for bringing a friend` },
    } as never,
    { idempotencyKey: `commish_gift_${giftId}` } as never,
  );
  return { status: "given" };
}

/** The first invoice a friend paid, found by the name their checkout gave them. */
export async function firstPaidInvoice(
  subscriptions: unknown[],
  stripe: StripeReader,
): Promise<Fields | null> {
  const { list } = stripe.invoices;
  if (!list) throw new ReferralsError("stripe_client_required");
  const found = await Promise.all(
    subscriptions.map(async (subscription) => {
      const own: Fields[] = [];
      const of = { subscription: idOf(subscription), status: "paid" };
      // The newest come first, so the first payment is on the last page.
      for await (const invoice of allOf("invoices", (page) =>
        list.call(stripe.invoices, { ...of, ...(page as Fields) } as never),
      ))
        own.push(invoice);
      return own;
    }),
  );
  const [first] = found
    .flat()
    .filter((invoice) => Number(invoice.amount_paid) > 0)
    .sort((a, b) => paidAt(a) - paidAt(b));
  return first ?? null;
}
