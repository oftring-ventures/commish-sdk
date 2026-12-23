import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { creditFriend, DOLLARS_METADATA, dollarsAtCheckout } from "./referral-dollars.js";
import {
  checkedGift,
  type GiftOutcome,
  giveGift,
  type OwnRewards,
  paidInvoices,
  type ReferralGift,
  TEST_CUSTOMER,
} from "./referral-gifts.js";
import {
  chargesFor,
  customersOf,
  type Fields,
  fields,
  idOf,
  moneyOf,
  paidWithCardOf,
  part,
  pickCustomer,
  type ReferralStripePerson,
  ReferralsError,
  record,
  type StripeReader,
  within,
} from "./referral-stripe.js";

export { type ReferralGift, type ReferralStripePerson, ReferralsError };

/** What a friend and the customer who shared each get. Both share one kind. */
export type ReferralReward = {
  kind: "months" | "dollars" | "credits" | "gigabytes" | "seats" | "other";
  friendAmount: number;
  customerAmount: number;
  /** Only `other` has a name of its own. */
  unitName: string | null;
};
export type ReferralRewardStatus = "waiting" | "review" | "earned" | "refunded" | "refused";
export type ReferralOpen =
  | { status: "found"; code: string; firstName: string | null; reward: ReferralReward }
  | { status: "unknown_link" };
export type ReferralJoin =
  | { status: "joined" | "already_joined"; reward: ReferralReward }
  | { status: "unknown_link" | "own_link" | "existing_customer"; reward: null };
export type ReferralPayment =
  | {
      status: "recorded" | "already_recorded";
      reward: { status: ReferralRewardStatus; waitsUntil: string };
    }
  | { status: "not_referred" };
export type ReferralRefund = {
  status: "reward_ended" | "reward_kept" | "no_reward" | "not_referred";
};
/** Who brought a friend. `customerId` is null once that customer has been erased. */
export type ReferredFriend =
  | { status: "referred"; customerId: string | null; rewardOpened: boolean }
  | { status: "not_referred" };
export type ReferralFriend = {
  /** Null once the friend has been erased. */
  friendId: string | null;
  joinedAt: string;
  status: "joined" | ReferralRewardStatus;
  paidAt: string | null;
  waitsUntil: string | null;
  reward: ReferralReward;
};
export type ReferralCustomer =
  | {
      status: "found";
      code: string;
      reward: ReferralReward;
      friendCount: number;
      earned: {
        kind: ReferralReward["kind"];
        unitName: string | null;
        amount: number;
        rewards: number;
      }[];
      friends: ReferralFriend[];
    }
  | { status: "no_link" };

/** `giveReward` and `rewardGiven` are for rewards in credits, gigabytes, seats and other units. */
export type ReferralsOptions = OwnRewards & {
  /** Defaults to COMMISH_REFERRALS_KEY. Without a key, nothing is reported. */
  key?: string;
  /** Includes /api/v1. Defaults to COMMISH_API_URL, then Commish itself. */
  apiUrl?: string;
  fetch?: typeof globalThis.fetch;
  /**
   * How Stripe knows someone, by the app's own ID for them. It is asked in a webhook,
   * where nobody is signed in. What it answers goes to Stripe and never to Commish.
   */
  findPerson?: (id: string) => Promise<ReferralStripePerson | null>;
  /** Where the functions that never throw say what went wrong. */
  log?: (message: string) => void;
};

type Method = (...input: never[]) => unknown;
/**
 * The type of the fields given to `checkout`, letter for letter, so Stripe’s own types
 * still accept them: “subscription” stays that word, and a list stays a plain list.
 */
export type CheckoutFields<T> = T extends unknown[] | Method
  ? T
  : T extends readonly unknown[]
    ? { -readonly [K in keyof T]: CheckoutFields<T[K]> }
    : T extends object
      ? [Extract<T[keyof T], Method>] extends [never]
        ? { [K in keyof T]: CheckoutFields<T[K]> }
        : T
      : T;

/** The metadata on a subscription that names the friend who pays for it. */
export const FRIEND_METADATA = "commish_friend";
/** How long a browser remembers whose link it opened. */
export const REFERRAL_COOKIE = "commish_referral";
export const REFERRAL_COOKIE_SECONDS = 30 * 24 * 60 * 60;

type Limits = { attempts: number; attemptMs: number; totalMs: number };

const keyPattern = /^cm_(test|live)_rk_[A-Za-z0-9_-]{32,128}$/;
const idPattern = /^[A-Za-z0-9._:-]{1,200}$/;
const codePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const patient: Limits = { attempts: 3, attemptMs: 5_000, totalMs: 12_000 };
// Someone is waiting for a page: sign-up, checkout, a friend's page.
const brisk: Limits = { attempts: 3, attemptMs: 2_000, totalMs: 5_000 };
// A checkout is waiting. Almost everyone in one has nothing to do with a referral.
const once: Limits = { attempts: 1, attemptMs: 1_500, totalMs: 1_500 };
/** Someone whose cookie names a link has a join or a reward to lose, so one more try. */
const twice: Limits = { attempts: 2, attemptMs: 1_500, totalMs: 3_000 };
/** How long checkouts leave Commish alone after it couldn't answer one. */
const pauseMs = 30_000;
const DAY = 86_400_000;
const validCode = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 3 && value.length <= 40 && codePattern.test(value);

function parsed(text: string): Fields {
  try {
    return fields(JSON.parse(text));
  } catch {
    return {};
  }
}
function externalId(value: unknown): string {
  // An email address doesn't fit, so one can't be sent by mistake.
  if (typeof value !== "string" || !idPattern.test(value)) throw new ReferralsError("invalid_id");
  return value;
}
function smallestUnits(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new ReferralsError("invalid_amount");
  return Number(value);
}
function addMonths(from: number, months: number): number {
  const date = new Date(from);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return date.getTime();
}
/** The metadata of an invoice's subscription, in current and older invoice shapes. */
const invoiceMetadata = (invoice: Fields): Fields =>
  fields(
    fields(fields(invoice.parent).subscription_details ?? invoice.subscription_details).metadata,
  );
function friendIn(metadata: Fields): string | null {
  const friend = metadata[FRIEND_METADATA];
  return typeof friend === "string" && idPattern.test(friend) ? friend : null;
}
const invoiceFriend = (invoice: Fields) => friendIn(invoiceMetadata(invoice));
/** The credit a friend still gets, when an event is about a subscription that says so. */
function promisedDollars(type: unknown, object: Fields) {
  const paid = type === "invoice.paid" || type === "invoice.payment_succeeded";
  const runs =
    String(type).startsWith("customer.subscription.") &&
    (object.status === "active" || object.status === "trialing");
  if (!paid && !runs) return null;
  const metadata = paid ? invoiceMetadata(object) : fields(object.metadata);
  const [friendId, customer] = [friendIn(metadata), idOf(object.customer)];
  const dollars = Number(metadata[DOLLARS_METADATA]);
  return friendId && customer && Number.isSafeInteger(dollars) && dollars > 0
    ? { friendId, customer, dollars }
    : null;
}

/** Rewards that wait for something the developer can change. Others wait for the customer. */
const waitingFor: Partial<Record<(GiftOutcome & { status: "later" })["reason"], string>> = {
  not_set_up: "A reward is waiting for you to write giveReward, or for it to return true",
  customer_not_found:
    "A reward is waiting because Stripe has no customer for that person, or several and none that stands out",
};

export class Referrals {
  private lastCheck = Number.NEGATIVE_INFINITY;
  private lastGifts = { stripe: Number.NEGATIVE_INFINITY, own: Number.NEGATIVE_INFINITY };
  private pausedUntil = 0;
  /** Whether Commish has said that referrals are on for this key. */
  private isOn = false;
  private saidClientIsMissing = false;
  /** Friends whose dollars are known to be there, so later events don't look again. */
  private readonly credited = new Set<string>();

  constructor(private readonly options: ReferralsOptions = {}) {}

  private get key(): string {
    return this.options.key ?? process.env.COMMISH_REFERRALS_KEY ?? "";
  }

  /** Null without a usable key: the app runs as if referrals weren't there. */
  get mode(): "test" | "live" | null {
    return (keyPattern.exec(this.key)?.[1] as "test" | "live" | undefined) ?? null;
  }

  /**
   * A mark of this project, in Test only. With it “commish add referrals” tells your app
   * from another one on the same computer. Nobody can work out the key from it.
   */
  get project(): string | null {
    if (this.mode !== "test") return null;
    return createHash("sha256")
      .update(this.key ?? "")
      .digest("hex")
      .slice(0, 12);
  }

  /**
   * `on` is whether customers get links: always in Test, and in Live after Go Live. Live
   * takes over the reward at that moment, so before it there is none.
   */
  reward(): Promise<{ mode: "test" | "live"; on: boolean; reward: ReferralReward | null }> {
    return this.request("GET", "");
  }

  /** A customer's own link. The same customer always gets the same code. */
  async link(input: {
    customerId: string;
    name?: string | null;
  }): Promise<{ code: string; created: boolean }> {
    const name = input.name?.trim();
    const link = await this.request<{ code: string; created: boolean }>("POST", "/links", {
      customerId: externalId(input.customerId),
      // An app without a name often falls back to the email address. It stays here.
      ...(name && !name.includes("@") ? { name } : {}),
    });
    // It becomes part of an address, so nothing else may stand in its place.
    if (!validCode(link.code)) throw new ReferralsError("invalid_response");
    return link;
  }

  /** Counts one opening, and answers what the friend's page shows. */
  open(code: string): Promise<ReferralOpen> {
    return this.request("POST", "/opens", { code }, brisk);
  }

  async joined(input: { code: string; friendId: string }): Promise<ReferralJoin> {
    return this.request(
      "POST",
      "/friends",
      { code: input.code, friendId: externalId(input.friendId) },
      brisk,
    );
  }

  /** Whether someone came from a link, and whose it was. */
  async friend(friendId: string): Promise<ReferredFriend> {
    return this.request("GET", `/friends/${externalId(friendId)}`, undefined, brisk);
  }

  /**
   * For every payment of a friend, renewals too. `amount` is what they paid, in the
   * currency's smallest unit, and `currency` three small letters, both as Stripe has them.
   * `sameCard` says whether the friend paid with a card of the customer who shared.
   * Null when that couldn't be compared.
   */
  async payment(input: {
    friendId: string;
    paymentId: string;
    paidAt: Date | string;
    amount: number;
    currency: string;
    sameCard: boolean | null;
  }): Promise<ReferralPayment> {
    if (typeof input.currency !== "string" || !/^[a-z]{3}$/.test(input.currency))
      throw new ReferralsError("invalid_currency");
    return this.request("POST", "/payments", {
      friendId: externalId(input.friendId),
      paymentId: externalId(input.paymentId),
      paidAt: new Date(input.paidAt).toISOString(),
      amount: smallestUnits(input.amount),
      currency: input.currency,
      sameCard: input.sameCard,
    });
  }

  /**
   * `amount` is how much of the payment went back so far, or null when all of it did.
   * All of it ends a reward that wasn't given yet. A part doesn't.
   */
  async refund(input: {
    friendId: string;
    paymentId: string;
    amount: number | null;
  }): Promise<ReferralRefund> {
    return this.request("POST", "/refunds", {
      friendId: externalId(input.friendId),
      paymentId: externalId(input.paymentId),
      amount: input.amount === null ? null : smallestUnits(input.amount),
    });
  }

  async customer(customerId: string): Promise<ReferralCustomer> {
    const path = `/customers/${externalId(customerId)}`;
    const customer = await this.request<ReferralCustomer>("GET", path, undefined, brisk);
    if (customer.status === "found" && !validCode(customer.code))
      throw new ReferralsError("invalid_response");
    return customer;
  }

  /**
   * Erases one person who asks, whether they shared, joined or both. Throws when Commish
   * can't be reached, and after Live was turned off, until a new Live key is in use.
   */
  async erase(customerId: string): Promise<{ status: "erased" | "not_found" }> {
    return this.request("DELETE", `/customers/${externalId(customerId)}`);
  }

  /**
   * The cookie value that remembers whose link was opened, and when. Null when the
   * code can't exist or there is no key. Opening the same link again keeps the
   * first time, so someone who signed up in between still counts as new.
   */
  remember(code: string, current?: string | null): string | null {
    const wanted = code.toLowerCase();
    if (!this.mode || !validCode(wanted)) return null;
    if (current && this.recall(current)?.code === wanted) return current;
    const body = `${wanted}.${Math.floor(Date.now() / 1000)}`;
    return `${body}.${this.sign(body)}`;
  }

  /** Reads that cookie. A value this app didn't write, or a stale one, is null. */
  recall(value: string | null | undefined): { code: string; openedAt: number } | null {
    if (!this.mode || !value || value.length > 200) return null;
    const [code = "", seconds = "", signature = "", ...rest] = value.split(".");
    if (rest.length || !validCode(code) || !/^[0-9]{1,12}$/.test(seconds)) return null;
    const expected = Buffer.from(this.sign(`${code}.${seconds}`));
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const openedAt = Number(seconds) * 1000;
    if (openedAt + REFERRAL_COOKIE_SECONDS * 1000 < Date.now()) return null;
    return { code, openedAt };
  }

  /**
   * Reports a new customer who came from a link. Never throws, and gives up after
   * five seconds, so it can't stop a sign-up. `done` is false when Commish couldn't
   * be reached, or before Go Live: keep the cookie, and the next call tries again.
   */
  async signedUp(input: {
    cookie: string | null | undefined;
    friendId: string;
    createdAt: Date | string | number | null | undefined;
  }): Promise<{ done: boolean; status: ReferralJoin["status"] | "no_link" | "unavailable" }> {
    if (!this.mode || !input.cookie) return { done: false, status: "no_link" };
    try {
      const came = this.cameFrom(input.cookie, input.createdAt);
      if (came.code === null) return { done: true, status: came.status };
      const { status } = await this.joined({ code: came.code, friendId: input.friendId });
      return { done: true, status };
    } catch (error) {
      this.report("A friend’s sign-up wasn’t reported", error);
      return { done: false, status: "unavailable" };
    }
  }

  /** The link a cookie names, if this account was made after opening it. */
  private cameFrom(
    cookie: string,
    createdAt: Date | string | number | null | undefined,
  ): { code: string } | { code: null; status: "no_link" | "existing_customer" } {
    const opened = this.recall(cookie);
    if (!opened) return { code: null, status: "no_link" };
    const created = createdAt == null ? Number.NaN : new Date(createdAt).getTime();
    // Someone who already had an account isn't a friend who joined. Five seconds
    // cover a database whose clock runs a little behind the app's.
    return created + 5_000 >= opened.openedAt
      ? { code: opened.code }
      : { code: null, status: "existing_customer" };
  }

  /**
   * The Checkout Session fields for a subscription, with what a referred friend
   * needs added: metadata that names them, and their free months as a trial or their
   * dollars as a coupon. Fields the app set stay, but Stripe takes no promotion codes
   * beside a coupon. Where a coupon can't take the dollars off, the metadata says that
   * they become credit once the subscription is there. A trial of the app's own comes first and the free months
   * follow it. Anyone Commish says isn't a friend gets back exactly what was passed in.
   * Never throws.
   *
   * Both are for a first subscription only, so they need the app's Stripe client to
   * confirm it. Commish is asked once, for a second and a half at most, and
   * not at all for thirty seconds after it couldn't answer. Without an answer the
   * metadata is added for anyone, so that a friend's payment still counts, and no reward.
   * Before Go Live nobody is a friend yet, and the fields stay as they are.
   *
   * `joining` sends a join that didn't get through at sign-up, with that same question.
   * With its cookie there are two tries, within three seconds. `done` is called
   * with what became of it when the cookie is no longer needed.
   */
  async checkout<const T extends object = Fields>(
    userId: string,
    params: T = {} as T,
    stripe?: unknown,
    joining?: {
      cookie: string | null | undefined;
      createdAt: Date | string | number | null | undefined;
      done?: (status: ReferralJoin["status"]) => void;
    },
  ): Promise<CheckoutFields<T>> {
    const given = params as Fields;
    const unchanged = params as CheckoutFields<T>;
    if (!this.mode || (given.mode !== undefined && given.mode !== "subscription")) return unchanged;
    let reward: ReferralReward | null = null;
    const cookie = joining?.cookie;
    const referred = this.recall(cookie) !== null;
    try {
      const code = cookie ? this.cameFrom(cookie, joining.createdAt).code : null;
      const friend = await this.friendAtCheckout(userId, code, referred ? twice : once);
      if (cookie)
        try {
          joining.done?.(friend.status);
        } catch {
          // The cookie stays, and the same answer comes next time.
        }
      if (!friend.reward) return unchanged;
      reward = friend.reward;
    } catch (error) {
      if (isNotLive(error)) return unchanged;
      this.report("A checkout went on without an answer about a referral", error);
      // This may be a friend, on any device. Named, their payment still counts, and
      // for everyone else Commish answers it with “not_referred” and records nothing.
      if (!idPattern.test(userId)) return unchanged;
    }
    const data = fields(given.subscription_data);
    const { allow_promotion_codes: _, ...plain } = given;
    let offer = given;
    const next: Fields = {
      ...data,
      metadata: { [FRIEND_METADATA]: userId, ...fields(data.metadata) },
    };
    // Stripe refuses a trial beside a fixed billing date, which would stop the sale.
    if (reward?.kind === "months" && data.billing_cycle_anchor !== undefined)
      this.report("A friend’s free month was left out", new ReferralsError("billing_cycle_anchor"));
    else if (reward?.kind === "months")
      try {
        const reader = stripe as StripeReader | undefined;
        if (await isFirstSubscription(userId, idOf(given.customer), reader))
          Object.assign(next, trialWith(reward.friendAmount, data));
      } catch (error) {
        this.report("A friend’s free month was left out", error);
      }
    else if (reward?.kind === "dollars")
      try {
        // Stripe takes one discount for a checkout, and the app's own comes first.
        if (Array.isArray(given.discounts) ? given.discounts.length : given.discounts)
          throw new ReferralsError("app_has_discounts");
        const reader = stripe as StripeReader | undefined;
        const [first, { coupon, error }] = await Promise.all([
          isFirstSubscription(userId, idOf(given.customer), reader),
          dollarsAtCheckout(reward.friendAmount, given, reader),
        ]);
        if (first && coupon) offer = { ...plain, discounts: [{ coupon }] };
        else if (first)
          next.metadata = {
            [DOLLARS_METADATA]: String(reward.friendAmount),
            ...fields(next.metadata),
          };
        if (first && error)
          this.report(
            "A friend’s coupon couldn’t be used. They get their dollars as credit after this checkout",
            error,
          );
      } catch (error) {
        this.report("A friend’s dollars off were left out of checkout", error);
      }
    return { ...offer, subscription_data: next } as CheckoutFields<T>;
  }

  private async friendAtCheckout(
    friendId: string,
    code: string | null,
    limits: Limits,
  ): Promise<ReferralJoin> {
    if (Date.now() < this.pausedUntil) throw new ReferralsError("recently_unavailable");
    // No link has the code "-", so it only ever finds someone who already joined.
    const body = { code: code ?? "-", friendId: externalId(friendId) };
    try {
      return await this.request("POST", "/friends", body, limits);
    } catch (error) {
      if (isOutage(error)) this.pausedUntil = Date.now() + pauseMs;
      throw error;
    }
  }

  /**
   * Reads one event the app has already verified, and reports a friend's payment, or
   * how much of one went back: refunds, and disputes that were lost. Pass the app's
   * Stripe client, which the last two need: Stripe sends no invoice with them. It also
   * compares the card that paid with the saved cards of the customer who shared, and
   * gives the rewards that are waiting. Never throws, so the webhook still answers.
   *
   * The invoice's ID names the payment, because all of these lead to it. What isn't
   * counted is logged with the event's ID, never with an ID of a person. Before Go Live
   * it does nothing, quietly.
   */
  async stripeEvent(event: unknown, stripe?: unknown): Promise<void> {
    const { id, type, livemode, created, data } = fields(event);
    // Test money must never earn a Live reward, or the other way round.
    if (!this.mode || (livemode === true) !== (this.mode === "live")) return;
    if (await this.waitsForGoLive()) return;
    const check = this.heardFromStripe();
    const eventId = typeof id === "string" && /^evt_[A-Za-z0-9_]{1,200}$/.test(id) ? id : undefined;
    try {
      const object = fields(fields(data).object);
      let answer: { status: string } | undefined;
      if (type === "invoice.paid" || type === "invoice.payment_succeeded")
        answer = await this.paidInvoice(
          object,
          typeof created === "number" ? created : null,
          stripe as StripeReader | undefined,
          eventId,
        );
      else if (type === "charge.refunded")
        answer = await this.returnedCharge(object, stripe as StripeReader | undefined);
      // Some bank debits are lost from the start, and never close.
      else if (
        (type === "charge.dispute.closed" || type === "charge.dispute.created") &&
        object.status === "lost"
      )
        answer = await this.lostDispute(object, stripe as StripeReader | undefined);
      if (answer?.status === "not_referred")
        this.report(
          "A Stripe event is from a customer who isn’t known as a referred friend. If nobody sent them, there’s nothing to do",
          new ReferralsError("not_referred"),
          eventId,
        );
    } catch (error) {
      this.report("A Stripe event wasn’t reported. Resend it in Stripe", error, eventId);
    }
    await this.creditFriend(type, fields(fields(data).object), stripe, eventId);
    await check;
    if (!stripe && !this.saidClientIsMissing) {
      this.saidClientIsMissing = true;
      this.report(
        "Customers who bring friends can’t get their rewards until referralPayment gets your Stripe client as its second argument",
        new ReferralsError("stripe_client_required"),
      );
    }
    await this.gifts(stripe);
  }

  /**
   * Gives the rewards that are waiting. With the app's Stripe client: credit for
   * customers who shared, and payments that were never reported. Without it, only what
   * friends get from `giveReward` when they join. At most once a minute for each, unless
   * `now`. Everything in it can stop anywhere and run again. Never throws.
   */
  async gifts(stripe?: unknown, { now = false } = {}): Promise<void> {
    const which = stripe ? "stripe" : "own";
    if (!this.mode || Date.now() < this.pausedUntil) return;
    if (!now && Date.now() - this.lastGifts[which] < 60_000) return;
    this.lastGifts[which] = Date.now();
    // What isn't done by then is handed out again a few minutes later.
    const until = Date.now() + 45_000;
    const reader = stripe as StripeReader | undefined;
    try {
      const body = { stripe: Boolean(stripe) };
      const { gifts, unpaidFriends } = await this.request<Fields>("POST", "/gifts/claim", body);
      for (const gift of Array.isArray(gifts) ? gifts : [])
        if (Date.now() < until) await this.give(fields(gift), reader);
      for (const friendId of reader && Array.isArray(unpaidFriends) ? unpaidFriends : [])
        if (Date.now() < until) await this.findPayment(friendId, reader as StripeReader);
    } catch (error) {
      this.report("Commish wasn’t asked for rewards that are waiting", error);
    }
  }

  /**
   * Asked before anything is read from Stripe, whose own refusals would be logged. Once
   * the answer was yes it isn't asked again, and no answer counts as yes.
   */
  private async waitsForGoLive(): Promise<boolean> {
    if (this.mode !== "live" || this.isOn) return false;
    try {
      return (await this.request<Fields>("GET", "", undefined, brisk)).on === false;
    } catch (error) {
      return isNotLive(error);
    }
  }

  /** Whether this is the made-up customer of the setup, who only exists in Test. */
  private isTestCustomer(id: unknown): boolean {
    return this.mode === "test" && id === TEST_CUSTOMER;
  }

  private async give(gift: Fields, stripe: StripeReader | undefined) {
    const { giftId } = gift;
    if (typeof giftId !== "string" || !/^rfg_[0-9a-f]{32}$/.test(giftId)) return;
    let outcome: object;
    try {
      const given: GiftOutcome = this.isTestCustomer(gift.personId)
        ? { status: "given" }
        : await within(
            giveGift(checkedGift(gift), { ...this.options, stripe, live: this.mode === "live" }),
            15_000,
          );
      outcome = given;
      if (given.status === "later") {
        const { status, reason, log = waitingFor[reason] } = given;
        if (log) this.report(log, new ReferralsError(reason), giftId);
        outcome = { status, reason };
      }
    } catch (error) {
      const unpriced = error instanceof ReferralsError && error.code === "price_unknown";
      this.report(
        unpriced
          ? "A reward in months is waiting, because that subscription has no single fixed price to take a month of"
          : "A reward wasn’t given. It’s tried again later",
        error,
        giftId,
        "app_unavailable",
      );
      outcome = { status: "later", reason: "failed" };
    }
    // An answer that is lost only means the gift is handed out again, and found there.
    await this.request("POST", `/gifts/${giftId}`, outcome).catch((error) =>
      this.report(
        "What became of a reward wasn’t reported. It’s checked again later",
        error,
        giftId,
      ),
    );
  }

  /** Gives a friend the dollars their checkout couldn't take off. */
  private async creditFriend(type: unknown, object: Fields, stripe: unknown, eventId?: string) {
    const promised = promisedDollars(type, object);
    if (!promised || this.credited.has(promised.friendId)) return;
    try {
      const reader = stripe as StripeReader | undefined;
      const given = await within(creditFriend(promised, reader, this.options.findPerson), 15_000);
      if (given.status === "later") throw new ReferralsError(given.reason);
      this.credited.add(promised.friendId);
      // The oldest one goes. Forgetting only costs a look at their balance.
      for (const oldest of this.credited)
        if (this.credited.size > 1000) this.credited.delete(oldest);
        else break;
    } catch (error) {
      this.report(
        "A friend’s dollars weren’t credited. It’s tried again at the next event of their subscription",
        error,
        eventId,
        "app_unavailable",
      );
    }
  }

  /** Looks for payments of a friend that were never reported, by the name in their metadata. */
  private async findPayment(friendId: unknown, stripe: StripeReader) {
    try {
      const id = externalId(friendId);
      const invoices = await within(
        subscriptionsNamed(id, stripe).then((found) => paidInvoices(found, stripe)),
        15_000,
      );
      for (const invoice of invoices) {
        try {
          // What went back goes first: once a payment is known, nobody looks here again.
          await this.reportReturned(id, invoice, stripe);
          await this.reportInvoice(id, invoice, null, stripe);
        } catch (error) {
          this.report(
            "A friend’s payment wasn’t reported. Resend its events in Stripe: refunds and disputes first, then invoice.paid",
            error,
            idOf(invoice) ?? undefined,
          );
        }
      }
    } catch (error) {
      this.report("Stripe wasn’t asked about a friend whose payment is missing", error);
    }
  }

  private async paidInvoice(
    invoice: Fields,
    created: number | null,
    stripe: StripeReader | undefined,
    eventId?: string,
  ) {
    const friendId = invoiceFriend(invoice);
    const paymentId = idOf(invoice);
    // Stripe also says that a payment succeeded when it was only a part of the invoice.
    if (invoice.status !== "paid") return;
    if (!friendId || !paymentId || !(Number(invoice.amount_paid) > 0)) return;
    return this.reportInvoice(friendId, invoice, created, stripe, eventId);
  }

  private async reportInvoice(
    friendId: string,
    invoice: Fields,
    created: number | null,
    stripe: StripeReader | undefined,
    eventId?: string,
  ) {
    const sameCard = await this.sameCard(friendId, invoice, stripe, eventId);
    if (sameCard === "not_referred") return { status: sameCard };
    const paid = fields(invoice.status_transitions).paid_at ?? created;
    return this.payment({
      friendId,
      paymentId: externalId(idOf(invoice)),
      paidAt: new Date(typeof paid === "number" ? paid * 1000 : Date.now()),
      amount: Number(invoice.amount_paid),
      currency: String(invoice.currency),
      sameCard,
    });
  }

  /**
   * Whether the friend paid with a card of the customer who shared. Anything that goes
   * wrong is null, so the payment itself is always reported.
   */
  private async sameCard(
    friendId: string,
    invoice: Fields,
    stripe: StripeReader | undefined,
    eventId?: string,
  ): Promise<boolean | null | "not_referred"> {
    try {
      const friend = await this.friend(friendId);
      if (friend.status === "not_referred") return friend.status;
      // The first payment decided. An erased customer has no card to compare with.
      if (friend.rewardOpened || !friend.customerId) return null;
      if (this.isTestCustomer(friend.customerId)) return null;
      return await within(this.compareCards(friend.customerId, invoice, stripe), 8_000);
    } catch (error) {
      this.report("A friend’s card wasn’t compared. Their payment still counts", error, eventId);
      return null;
    }
  }

  private async compareCards(
    customerId: string,
    invoice: Fields,
    stripe: StripeReader | undefined,
  ): Promise<boolean | null> {
    if (!stripe) throw new ReferralsError("stripe_client_required");
    const person = await this.options.findPerson?.(customerId);
    const customer = person && (await pickCustomer(await customersOf(person, stripe), stripe));
    return customer ? paidWithCardOf(customer, invoice, stripe) : null;
  }

  private async returnedCharge(charge: Fields, stripe: StripeReader | undefined) {
    if (!stripe) throw new ReferralsError("stripe_client_required");
    const invoiceId = await within(chargeInvoice(charge, stripe), 8_000);
    if (!invoiceId) return;
    const invoice = fields(await within(stripe.invoices.retrieve(invoiceId), 8_000));
    const friendId = invoiceFriend(invoice);
    return friendId ? this.reportReturned(friendId, invoice, stripe) : undefined;
  }

  private async lostDispute(dispute: Fields, stripe: StripeReader | undefined) {
    if (!stripe) throw new ReferralsError("stripe_client_required");
    const charge = await within(
      part(stripe, "charges").retrieve(externalId(idOf(dispute.charge))),
      8_000,
    );
    return this.returnedCharge(fields(charge), stripe);
  }

  /** Reports how much of an invoice went back so far, if anything did. */
  private async reportReturned(friendId: string, invoice: Fields, stripe: StripeReader) {
    const look = async () =>
      moneyOf(await chargesFor(invoice, stripe), stripe, invoice.amount_paid);
    const { back, all } = await within(look(), 8_000);
    if (!back) return;
    return this.refund({
      friendId,
      paymentId: externalId(idOf(invoice)),
      // All of what an unpaid invoice got so far isn't all of the payment yet.
      amount: all && invoice.status === "paid" ? null : back,
    });
  }

  /** Lets the setup page see that Stripe reaches this app. Test only. */
  private async heardFromStripe() {
    if (this.mode !== "test" || Date.now() - this.lastCheck < 60_000) return;
    this.lastCheck = Date.now();
    await this.request("POST", "/checks", { check: "payments" }, brisk).catch((error) =>
      this.report("A Stripe event wasn’t noted", error),
    );
  }

  private sign(body: string): string {
    return createHmac("sha256", this.key)
      .update(`referral-link:${body}`)
      .digest("base64url")
      .slice(0, 32);
  }

  private report(what: string, error: unknown, about?: string, otherwise = "stripe_unavailable") {
    // Nothing went wrong: referrals aren't there yet.
    if (isNotLive(error)) return;
    const code =
      error instanceof ReferralsError
        ? error.code
        : fields(error).type === "StripePermissionError"
          ? "stripe_permission_missing"
          : typeof fields(error).type === "string"
            ? "stripe_unavailable"
            : otherwise;
    try {
      (this.options.log ?? console.error)(
        `Commish: ${what} (${[code, about].filter(Boolean).join(", ")}).`,
      );
    } catch {
      // A broken logger must not break a sign-up either.
    }
  }

  // Every report can be sent twice without changing anything, so all are retried.
  private async request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: object,
    limits: Limits = patient,
  ): Promise<T> {
    const key = this.key;
    if (!key) throw new ReferralsError("missing_key");
    if (!keyPattern.test(key)) throw new ReferralsError("invalid_key");
    const base = apiBase(this.options.apiUrl ?? process.env.COMMISH_API_URL);
    const deadline = Date.now() + limits.totalMs;
    for (let attempt = 1; ; attempt += 1) {
      let failure: ReferralsError;
      let wait = 200 * 3 ** (attempt - 1);
      try {
        const response = await (this.options.fetch ?? fetch)(`${base}/referrals${path}`, {
          method,
          headers: {
            authorization: `Bearer ${key}`,
            accept: "application/json",
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(
            Math.max(1, Math.min(limits.attemptMs, deadline - Date.now())),
          ),
        });
        // A connection that stalls or breaks here counts as no answer, like one that never opened.
        const answer = parsed(await response.text());
        if (response.ok && record(answer.data)) {
          this.isOn = answer.data.on !== false;
          return answer.data as T;
        }
        const code = fields(answer.error).code;
        const requestId = fields(answer.error).request_id;
        failure = new ReferralsError(
          typeof code === "string" && /^[a-z_]{1,64}$/.test(code)
            ? code
            : response.ok
              ? "invalid_response"
              : "request_failed",
          response.status,
          typeof requestId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(requestId)
            ? requestId
            : undefined,
        );
        if (response.status !== 429 && response.status < 500 && !response.ok) throw failure;
        const after = Number(response.headers.get("retry-after"));
        if (after > 0) wait = Math.max(wait, after * 1000);
      } catch (error) {
        if (error instanceof ReferralsError) throw error;
        // The cause can hold the address and headers of the request, so it stays out.
        failure = new ReferralsError("unreachable");
      }
      if (attempt >= limits.attempts || Date.now() + wait >= deadline) throw failure;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** What a Live key is answered until someone presses Go Live. */
const isNotLive = (error: unknown) => error instanceof ReferralsError && error.code === "not_live";

/** No answer, or one that says to come back later. A refusal is about one request only. */
function isOutage(error: unknown): boolean {
  if (!(error instanceof ReferralsError)) return false;
  return error.code === "unreachable" || error.status === 429 || error.status >= 500;
}

/**
 * Whether Stripe confirms that a friend has never had a subscription, by the customer
 * and by the name an earlier checkout gave it. Throws when Stripe can't say.
 */
async function isFirstSubscription(
  friendId: string,
  customer: string | null,
  stripe: StripeReader | undefined,
): Promise<boolean> {
  const subscriptions = stripe?.subscriptions;
  if (!subscriptions) throw new ReferralsError("stripe_client_required");
  const [own, named] = await within(
    Promise.all([
      customer
        ? subscriptions.list({ customer, status: "all", limit: 1 } as never)
        : { data: [] as unknown[] },
      subscriptionsNamed(friendId, stripe),
    ]),
    4_000,
  );
  return own.data.length === 0 && named.length === 0;
}
/** The subscriptions that name this friend in their metadata. */
async function subscriptionsNamed(friendId: string, stripe: StripeReader): Promise<unknown[]> {
  const subscriptions = stripe.subscriptions;
  if (!subscriptions?.search) throw new ReferralsError("stripe_client_required");
  const { data } = await subscriptions.search({
    query: `metadata["${FRIEND_METADATA}"]:"${friendId}"`,
    limit: 100,
  } as never);
  // Stripe's search doesn't tell "aB" from "Ab", and an ID can.
  return data.filter((item) => fields(fields(item).metadata)[FRIEND_METADATA] === friendId);
}

/**
 * The trial with the free months after the app's own. Whole days rather than a moment,
 * so a checkout that is tried again asks Stripe for the same thing. Two years at most,
 * which is what Stripe allows.
 */
function trialWith(months: number, data: Fields): Fields {
  const today = Math.floor(Date.now() / DAY) * DAY;
  if (typeof data.trial_end === "number") {
    const latest = Date.now() + 730 * DAY;
    for (let count = Math.min(months, 24); count > 0; count -= 1) {
      const end = addMonths(data.trial_end * 1000, count);
      if (end <= latest) return { trial_end: end / 1000 };
    }
    return {};
  }
  const own = typeof data.trial_period_days === "number" ? data.trial_period_days : 0;
  const start = today + own * DAY;
  const free = (addMonths(start, Math.min(months, 24)) - start) / DAY;
  return { trial_period_days: Math.min(own + free, 730) };
}

async function chargeInvoice(charge: Fields, stripe: StripeReader): Promise<string | null> {
  // Before March 2025 a charge named its invoice. Since then, Stripe lists the link.
  const named = idOf(charge.invoice);
  if (named) return named;
  const intent = idOf(charge.payment_intent);
  if (!intent) return null;
  if (stripe.invoicePayments) {
    const { data } = await stripe.invoicePayments.list({
      payment: { type: "payment_intent", payment_intent: intent },
      limit: 1,
    } as never);
    return idOf(fields(data[0]).invoice);
  }
  // An older client still gets the older shape when it asks for itself.
  const id = idOf(charge);
  return id && stripe.charges ? idOf(fields(await stripe.charges.retrieve(id)).invoice) : null;
}

function apiBase(value = "https://app.commish.sh/api/v1"): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ReferralsError("invalid_api_url");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && local))
  )
    throw new ReferralsError("invalid_api_url");
  return url.href.replace(/\/$/, "");
}

/** One per app. Reads the key when it's used, so a build without one still works. */
export const createReferrals = (options?: ReferralsOptions) => new Referrals(options);
