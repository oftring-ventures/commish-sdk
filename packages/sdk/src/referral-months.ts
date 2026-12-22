// What a reward in months is worth: credit for as much as the customer pays for them.
import {
  allOf,
  chargesFor,
  type Fields,
  fields,
  idOf,
  isFriendDiscount,
  moneyOf,
  paidAt,
  part,
  ReferralsError,
  record,
  type StripeReader,
  subscriptionsOf,
} from "./referral-stripe.js";

/** From when on a month's price counts, and whether a customer without one has to wait. */
export type Since = { friendPaid: number; live: boolean };
export const monthAgo = () => Date.now() / 1000 - 30 * 86_400;

/** How many months a price covers each time, or null when Stripe bills it by use. */
function monthsOf(item: unknown): number | null {
  const { interval, interval_count, usage_type } = fields(
    fields(fields(item).price ?? fields(item).plan).recurring ?? fields(item).plan,
  );
  if (usage_type === "metered") return null;
  const one = { day: 12 / 365, week: 84 / 365, month: 1, year: 12 }[String(interval)];
  const count = interval_count ?? 1;
  return one && typeof count === "number" && count > 0 ? one * count : null;
}
const amounts = (value: unknown) => (Array.isArray(value) ? value : []).map(fields);
const sum = (items: Fields[]) => items.reduce((all, { amount }) => all + Number(amount), 0);
/**
 * What a line of an invoice costs, after discounts and with the tax on top of it. Those in
 * `addBack` are undone, with their part of the tax.
 */
function lineTotal(line: Fields, addBack: Set<string | null> = new Set()): number {
  const tax = amounts(line.taxes ?? line.tax_amounts).filter(({ tax_behavior, inclusive }) =>
    tax_behavior === undefined ? inclusive === false : tax_behavior === "exclusive",
  );
  const discounts = amounts(line.discount_amounts);
  const net = Number(line.amount) - sum(discounts);
  const back = sum(discounts.filter(({ discount }) => addBack.has(idOf(discount))));
  return net + sum(tax) + back * (net > 0 ? 1 + sum(tax) / net : 1);
}
/** The item of a subscription a line bills for a whole period, or null for anything else. */
function regularItem(line: Fields): string | null {
  const details = fields(fields(line.parent).subscription_item_details);
  if (details.proration ?? line.proration) return null;
  return idOf(details.subscription_item ?? line.subscription_item);
}
type Cost = { cost: number; currency: unknown };
const priceUnknown = () => new ReferralsError("price_unknown");
function itemsOf(subscription: Fields): Fields[] {
  const { data, has_more } = fields(subscription.items);
  if (has_more) throw priceUnknown();
  return Array.isArray(data) ? data.map(fields) : [];
}
/** The items of a subscription with a fixed price, and how many months each one covers. */
function fixedItems(subscription: Fields) {
  const all = itemsOf(subscription);
  const months = new Map(
    all.flatMap((item) => {
      const [id, count] = [idOf(item), monthsOf(item)];
      return id && count ? [[id, count] as const] : [];
    }),
  );
  return { months, onlyFixed: months.size === all.length };
}
/** Every line of an invoice or of an estimate. Stripe shows the first few with it. */
async function linesOf(bill: Fields, stripe: StripeReader): Promise<Fields[]> {
  const shown = fields(bill.lines);
  if (!shown.has_more && Array.isArray(shown.data)) return shown.data.map(fields);
  const { listLineItems } = stripe.invoices;
  if (!listLineItems) throw new ReferralsError("stripe_client_required");
  const id = idOf(bill) ?? "";
  const lines: Fields[] = [];
  for await (const line of allOf("lines", (page) => listLineItems.call(stripe.invoices, id, page)))
    lines.push(line);
  return lines;
}
/**
 * What a month will cost from now on, from Stripe's own estimate of the regular bill, so
 * with tax and lasting discounts. What is billed by use isn't in it.
 */
async function costToday(subscription: Fields, stripe: StripeReader): Promise<Cost> {
  const { months, onlyFixed } = fixedItems(subscription);
  // The estimate only holds what is billed next, so never a monthly and a yearly part.
  const [every] = months.values();
  if (!every || [...months.values()].some((count) => count !== every)) throw priceUnknown();
  if (!stripe.invoices.createPreview) throw new ReferralsError("stripe_client_required");
  const bill = fields(
    await stripe.invoices.createPreview({
      customer: idOf(subscription.customer),
      subscription: idOf(subscription),
      preview_mode: "recurring",
    } as never),
  );
  const { currency } = bill;
  if (onlyFixed) return { cost: Number(bill.total) / every, currency };
  let cost = 0;
  const counted = new Set<string>();
  for (const line of await linesOf(bill, stripe)) {
    const id = regularItem(line);
    if (!id || !months.has(id)) continue;
    counted.add(id);
    cost += lineTotal(line) / every;
  }
  if (counted.size !== months.size) throw priceUnknown();
  return { cost, currency };
}
/** The prices seen so far, by ID. How long one lasts never changes. */
type Prices = Map<string, Fields>;
/** Looks up the prices that aren't known yet. Stripe allows 25 requests a second. */
async function learn(ids: string[], prices: Prices, stripe: StripeReader): Promise<void> {
  const unknown = [...new Set(ids)].filter((id) => !prices.has(id));
  for (let i = 0; i < unknown.length; i += 5)
    await Promise.all(
      unknown.slice(i, i + 5).map(async (id) => {
        prices.set(id, fields(await part(stripe, "prices").retrieve(id)));
      }),
    );
}
/** What the regular lines of an invoice come to for a month, by the prices they had then. */
async function costOn(invoice: Fields, prices: Prices, stripe: StripeReader): Promise<number> {
  // An item can have another price by now, so the line says which one was paid.
  const regular = (await linesOf(invoice, stripe))
    .filter(regularItem)
    .map((line) => ({ line, price: fields(fields(line.pricing).price_details).price }));
  await learn(
    regular.flatMap(({ price }) => (typeof price === "string" ? price : [])),
    prices,
    stripe,
  );
  // Someone who was a friend first had dollars off once. Their months don't cost less.
  const friends = amounts(invoice.total_discount_amounts)
    .filter(({ discount }) => isFriendDiscount(discount))
    .map(({ discount }) => idOf(discount));
  let cost = 0;
  for (const { line, price } of regular) {
    const known = typeof price === "string" ? prices.get(price) : price;
    const count = monthsOf(known ? { price: known } : line);
    if (count) cost += lineTotal(line, new Set(friends)) / count;
  }
  return cost;
}
/** What the credit notes of a paid invoice gave back in another way than to the card. */
async function otherwiseBack(invoice: Fields, stripe: StripeReader): Promise<number> {
  const notes = part(stripe, "creditNotes");
  const of = { invoice: idOf(invoice), expand: ["data.customer_balance_transaction"] };
  let back = 0;
  try {
    for await (const note of allOf("credit_notes", (page) =>
      notes.list({ ...of, ...(page as Fields) } as never),
    )) {
      if (note.status !== "issued") continue;
      const credit = Number(fields(note.customer_balance_transaction).amount ?? 0);
      back += Math.abs(credit) + Number(note.out_of_band_amount ?? 0);
    }
  } catch (error) {
    if (fields(error).type !== "StripePermissionError") throw error;
    throw new ReferralsError("stripe_permission_missing: Credit Notes");
  }
  return back;
}
/**
 * What a month cost on a paid invoice, or null when it says nothing about that: a change in
 * between, nothing to pay, or money that went back or is in a dispute.
 */
async function costPaid(
  invoice: Fields,
  prices: Prices,
  stripe: StripeReader,
): Promise<number | null> {
  const total = Number(invoice.total);
  if (!(total > 0)) return null;
  const cost = await costOn(invoice, prices, stripe);
  if (!(cost > 0)) return null;
  const charges = await chargesFor(invoice, stripe);
  if ((await moneyOf(charges, stripe)) !== "kept") return null;
  // A part that went back, to the card or as credit, wasn't paid either. Nor was a part
  // that was taken off before they paid.
  const refunds = charges.reduce((sum, charge) => sum + Number(charge.amount_refunded ?? 0), 0);
  const noted = Number(invoice.post_payment_credit_notes_amount ?? 0);
  // A note can be about money that went back to the card, so with both the notes say more.
  const later =
    refunds && noted ? refunds + (await otherwiseBack(invoice, stripe)) : refunds + noted;
  const back = later + Number(invoice.pre_payment_credit_notes_amount ?? 0);
  return back < total ? cost * (1 - back / total) : null;
}
/**
 * The least a month cost on any invoice paid since the friend paid, and on the one before.
 * So a big invoice that is paid now, and goes back once the credit is there, changes
 * nothing. Null when nothing was paid, and "too_new" when nothing was paid long enough ago.
 */
async function leastPaid(
  subscription: Fields,
  { friendPaid, live }: Since,
  prices: Prices,
  stripe: StripeReader,
): Promise<Cost | "too_new" | null> {
  const { list } = stripe.invoices;
  if (!list) throw new ReferralsError("stripe_client_required");
  const of = {
    subscription: idOf(subscription),
    status: "paid",
    expand: ["data.total_discount_amounts.discount"],
  };
  const invoices: Fields[] = [];
  for await (const invoice of allOf("invoices", (page) =>
    list.call(stripe.invoices, { ...of, ...(page as Fields) } as never),
  ))
    invoices.push(invoice);
  // Stripe sorts them by when they were made, and an old one can be paid late.
  invoices.sort((a, b) => paidAt(b) - paidAt(a));
  let least: Cost | null = null;
  let first = Number.POSITIVE_INFINITY;
  for (const invoice of invoices) {
    const cost = await costPaid(invoice, prices, stripe);
    if (cost === null) continue;
    if (!least || cost < least.cost) least = { cost, currency: invoice.currency };
    first = Math.min(first, paidAt(invoice));
    if (first <= friendPaid) return least;
  }
  return least && live && !(first <= monthAgo()) ? "too_new" : least;
}

/** Stripe writes these with two decimals, and takes whole units only. */
const wholeUnits = ["isk", "ugx"];
/** These have three decimals, and Stripe wants the last one to be zero. */
const threeDecimals = ["bhd", "jod", "kwd", "omr", "tnd"];
function inCurrency(value: number, currency: string): number {
  if (wholeUnits.includes(currency)) return Math.round(value / 100) * 100;
  return threeDecimals.includes(currency) ? Math.floor(value / 10) * 10 : Math.round(value);
}
/**
 * What these months are worth: the least the customer paid for one since their friend paid,
 * or what one costs today if that is less. So nobody can make a reward bigger by changing
 * their plan for a while. Null while there is no subscription that was paid.
 */
export async function monthsWorth(
  months: number,
  customer: string,
  since: Since,
  stripe: StripeReader,
): Promise<{ amount: number; currency: string } | "too_new" | null> {
  const subscriptions = await subscriptionsOf(customer, stripe);
  const priced = subscriptions.filter((item) => fixedItems(item).months.size);
  if (subscriptions.length && !priced.length) throw priceUnknown();
  const prices: Prices = new Map();
  // The one they have had the longest decides, when they pay for several.
  for (const subscription of priced.sort((a, b) => Number(a.created) - Number(b.created))) {
    for (const { price } of itemsOf(subscription)) {
      const id = idOf(price);
      if (id && record(price)) prices.set(id, price);
    }
    const paid = await leastPaid(subscription, since, prices, stripe);
    if (paid === "too_new") return paid;
    if (!paid) continue;
    const today = await costToday(subscription, stripe);
    const cost = Math.min(paid.cost, today.cost);
    if (cost === 0) continue;
    const { currency } = today;
    if (typeof currency !== "string" || currency !== paid.currency) throw priceUnknown();
    const amount = inCurrency(cost * months, currency);
    if (!(amount > 0)) throw priceUnknown();
    return { amount, currency };
  }
  return null;
}
