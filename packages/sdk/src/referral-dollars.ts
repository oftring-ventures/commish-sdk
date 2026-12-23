// What a friend gets off in dollars: a coupon at their first checkout, or credit on their
// Stripe balance right after it where a coupon can't do that.
import { createHash } from "node:crypto";
import { alreadyGiven, dollarsFor, type GiftOutcome, giveCredit } from "./referral-gifts.js";
import {
  customersOf,
  type Fields,
  fields,
  friendCoupon,
  idOf,
  part,
  type ReferralStripePerson,
  ReferralsError,
  record,
  type StripeReader,
  within,
} from "./referral-stripe.js";

/** On a subscription whose friend gets this many dollars as credit, once it is there. */
export const DOLLARS_METADATA = "commish_friend_dollars";

/** The price of one, in cents, or null when Stripe only knows it from how much is used or bought. */
function unitPrice(price: Fields): number | null {
  const metered = fields(price.recurring).usage_type === "metered";
  if (metered || price.billing_scheme === "tiered" || price.transform_quantity) return null;
  const amount = price.unit_amount ?? price.unit_amount_decimal;
  return amount === null || amount === undefined || !(Number(amount) >= 0) ? null : Number(amount);
}
/**
 * The least a checkout can come to, in cents, or null when that can't be known. Throws
 * unless everything in it is sold in US dollars, because a coupon would stop the sale.
 */
async function leastTotal(params: Fields, stripe: StripeReader) {
  const lines = Array.isArray(params.line_items) ? params.line_items.map(fields) : [];
  const customer = idOf(params.customer);
  const [prices, buyer] = await Promise.all([
    Promise.all(
      lines.map(async ({ price, price_data }) => {
        const id = idOf(price);
        if (record(price_data)) return price_data;
        return id ? fields(await part(stripe, "prices").retrieve(id)) : {};
      }),
    ),
    customer ? part(stripe, "customers").retrieve(customer) : null,
  ]);
  const currencies = [
    params.currency ?? "usd",
    fields(buyer).currency ?? "usd",
    ...prices.map(({ currency }) => currency),
  ];
  if (!lines.length || currencies.some((currency) => String(currency).toLowerCase() !== "usd"))
    throw new ReferralsError("currency");
  let total = 0;
  let canGrow = Array.isArray(params.optional_items) && params.optional_items.length > 0;
  for (const [i, price] of prices.entries()) {
    const unit = unitPrice(price);
    if (unit === null) return { total: null, canGrow };
    const { quantity, adjustable_quantity } = fields(lines[i]);
    const { enabled, minimum } = fields(adjustable_quantity);
    const count = Number(quantity ?? 1);
    if (enabled) canGrow = true;
    // One that can go down to none still leaves something to buy when it's the only one.
    const least = Math.max(lines.length === 1 ? 1 : 0, Number(minimum ?? 0));
    total += unit * (enabled ? Math.min(count, least) : count);
  }
  return { total: Number.isFinite(total) ? total : null, canGrow };
}
/**
 * Whether these dollars can come off the first invoice. A trial of the app's own makes
 * that one $0, which would use up the coupon. Stripe charges nothing at all or at least
 * 50 cents, so a total that isn't known, or can end up in between, doesn't fit either.
 */
async function fitsFirstInvoice(off: number, params: Fields, stripe: StripeReader) {
  const { total, canGrow } = await leastTotal(params, stripe);
  const { trial_end, trial_period_days, billing_cycle_anchor } = fields(params.subscription_data);
  if (trial_end || trial_period_days || billing_cycle_anchor || total === null) return false;
  const left = total - off;
  return left >= 50 || (left <= 0 && !canGrow);
}

/** The coupon for this many dollars. The same one serves every friend. */
async function couponFor(dollars: number, stripe: StripeReader): Promise<string> {
  const coupons = part(stripe, "coupons");
  const id = friendCoupon(dollars);
  const known = async () => fields(await coupons.retrieve(id, { expand: ["applies_to"] } as never));
  let coupon: Fields;
  try {
    coupon = await known();
  } catch (error) {
    if (fields(error).code !== "resource_missing") throw error;
    try {
      // No idempotency key: within a day it would answer with a coupon since deleted.
      coupon = fields(
        await coupons.create({
          id,
          amount_off: dollars * 100,
          currency: "usd",
          duration: "once",
          name: `$${dollars} off from a friend`,
        } as never),
      );
    } catch (reason) {
      // Another checkout made it in between.
      if (fields(reason).code !== "resource_already_exists") throw reason;
      coupon = await known();
    }
  }
  const { amount_off, currency, duration, valid, applies_to } = coupon;
  const same = amount_off === dollars * 100 && currency === "usd" && duration === "once";
  // One for some products only takes nothing off the others.
  if (!same || valid !== true || applies_to) throw new ReferralsError("coupon_changed");
  return id;
}

/**
 * How a friend gets their dollars at this checkout: the coupon's ID, or null for credit
 * afterwards, with what went wrong if something did. Throws when they can't get them.
 */
export async function dollarsAtCheckout(
  dollars: number,
  params: Fields,
  stripe: StripeReader | undefined,
): Promise<{ coupon: string | null; error?: unknown }> {
  if (!stripe) throw new ReferralsError("stripe_client_required");
  const find = async () => {
    const fits = await fitsFirstInvoice(dollars * 100, params, stripe);
    return { coupon: fits ? await couponFor(dollars, stripe) : null };
  };
  try {
    // Someone is waiting for this checkout.
    return await within(find(), 4_000);
  } catch (error) {
    if (error instanceof ReferralsError && error.code === "currency") throw error;
    return { coupon: null, error };
  }
}

/** Gives a friend their dollars as credit, once for each friend, however often it's asked. */
export async function creditFriend(
  { friendId, dollars, customer }: { friendId: string; dollars: number; customer: string },
  stripe: StripeReader | undefined,
  findPerson?: (id: string) => Promise<ReferralStripePerson | null>,
): Promise<GiftOutcome> {
  if (!stripe) throw new ReferralsError("stripe_client_required");
  const id = `friend_${createHash("sha256").update(friendId).digest("hex").slice(0, 32)}`;
  // A second checkout can have made another customer for the same person.
  const person = await findPerson?.(friendId);
  const others = person ? await customersOf(person, stripe) : [];
  if (await alreadyGiven(id, [...new Set([customer, ...others])], stripe))
    return { status: "given" };
  const credit = await dollarsFor(dollars, customer, stripe);
  if ("status" in credit) return credit;
  await giveCredit(customer, credit, { id, what: `$${dollars}`, why: "joining" }, stripe);
  return { status: "given" };
}
