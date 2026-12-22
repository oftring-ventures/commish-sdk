// Added by “commish add referrals”. It’s yours: change anything here.
import {
  type CheckoutFields,
  createReferrals,
  REFERRAL_COOKIE,
  REFERRAL_COOKIE_SECONDS,
  type ReferralGift,
  type ReferralOpen,
  type ReferralStripePerson,
} from "@commish/sdk/referrals";
import { cookies, headers } from "next/headers";
import { after } from "next/server";

/** The name your customers and their friends read. */
export const appName = "__APP_NAME__";
/** Where a friend goes to join. */
export const signUpPath = "__SIGN_UP_PATH__";

/** Reads COMMISH_REFERRALS_KEY. Without it, everything here quietly does nothing. */
export const referrals = createReferrals({
  findPerson: personInStripe,
  giveReward,
  rewardGiven,
});

export type Person = {
  /** Your own ID for them. Never an email address. */
  id: string;
  name?: string | null;
  createdAt?: Date | string | number | null;
};

// person:start
/** The person signed in to this request, or null when nobody is. */
export async function signedInPerson(): Promise<Person | null> {
  // commish:fill-in  Return your signed-in customer here, then delete this line.
  return null;
}
// person:end

// stripe:start
/**
 * How Stripe knows one of your people, by your own ID for them: their Stripe customer
 * ID if you keep it, otherwise their email address. It goes to Stripe, never to Commish.
 * It runs in your webhook, where nobody is signed in, so read it from your database.
 */
export async function personInStripe(_id: string): Promise<ReferralStripePerson | null> {
  // commish:fill-in  Return { customerId } or { email } for this ID, then delete this line.
  return null;
}
// stripe:end

/**
 * Only for a reward in credits, gigabytes, seats or a unit of your own: gives it to one
 * of your people, by your own ID for them. Months and dollars are given without this.
 * It can be called twice for the same `giftId`. Save that ID together with what you
 * give, and give nothing when it’s already there. Return true once they have it.
 */
export async function giveReward(_gift: ReferralGift): Promise<boolean> {
  // commish:fill-in  Add _gift.amount to this person’s account, then delete this line.
  return false;
}

/** Whether giveReward gave this one before, by the ID it saved. It’s asked first. */
export async function rewardGiven(_giftId: string): Promise<boolean> {
  // commish:fill-in  Look for _giftId where giveReward saves it, then delete this line.
  return false;
}

/**
 * Names for the friends a customer brought, by your own ID for each. Commish never
 * has them. Until you fill this in, the widget says “A friend”.
 */
export async function friendNames(_ids: string[]): Promise<Record<string, string>> {
  return {};
}

/**
 * Call this once a new customer has an account. It reports whose link they came
 * from, if any. It never throws, and never holds up a sign-up for over five seconds.
 * False means a join is still waiting to be sent, and the next call tries again.
 */
export async function friendJoined(
  person?: { id: string; createdAt?: Person["createdAt"]; created_at?: string } | null,
): Promise<boolean> {
  try {
    const jar = await cookies();
    const cookie = jar.get(REFERRAL_COOKIE)?.value;
    if (!cookie) return true;
    const friend = person ?? (await signedInPerson());
    if (!friend) return false;
    const createdAt = friend.createdAt ?? ("created_at" in friend ? friend.created_at : null);
    const { done, status } = await referrals.signedUp({
      cookie,
      friendId: friend.id,
      createdAt,
    });
    if (done) forget(jar);
    if (status === "joined") giveWaiting({ now: true });
    return done;
  } catch {
    return false;
  }
}

/** Gives friends what they get for joining, once your response is sent. */
export function giveWaiting(options?: { now?: boolean }): void {
  const give = () => referrals.gifts(undefined, options);
  try {
    after(give);
  } catch {
    // Outside a request, there’s no response to wait for.
    void give();
  }
}

function forget(jar: Awaited<ReturnType<typeof cookies>>) {
  try {
    jar.delete(REFERRAL_COOKIE);
  } catch {
    // A page that is already rendering can’t drop a cookie. It ends by itself then.
  }
}

/**
 * Wrap the fields of a subscription’s Checkout Session in this. A friend gets their
 * free months or dollars off, and their payment counts. Everyone else gets your fields
 * unchanged, or with their own ID as metadata while Commish can’t be reached.
 * Pass your Stripe client: it confirms that this is their first subscription.
 */
export async function withReferral<const T extends object>(
  params: T,
  stripe?: unknown,
): Promise<CheckoutFields<T>> {
  try {
    const person = await signedInPerson();
    if (person) {
      const jar = await cookies();
      // The cookie is still here if their join couldn’t be sent at sign-up.
      return await referrals.checkout(person.id, params, stripe, {
        cookie: jar.get(REFERRAL_COOKIE)?.value,
        createdAt: person.createdAt,
        done: (status) => {
          if (status === "joined") giveWaiting({ now: true });
          forget(jar);
        },
      });
    }
  } catch {
    // Your checkout goes on without it.
  }
  return params as CheckoutFields<T>;
}

/**
 * Call this in your Stripe webhook, with the event Stripe’s signature already proved.
 * It runs after your response, so it never holds up or fails your own handling. It
 * also gives rewards that are waiting: Stripe’s events are when your app looks for them.
 *
 * Commish gets the friend’s ID in your app, the payment’s ID, the time, the amount, the
 * currency, how much went back later, and whether the card was one of the customer who
 * shared: yes, no or unknown. It never gets a name, an email address, a card or a Stripe
 * key from this. The events it uses most are invoice.paid, charge.refunded and charge.dispute.closed.
 */
export function referralPayment(event: unknown, stripe?: unknown): void {
  const report = () => referrals.stripeEvent(event, stripe);
  try {
    after(report);
  } catch {
    // Outside a request, such as in a queue of your own, there’s no response to wait for.
    void report();
  }
}

/** What a friend’s page shows. Counts the opening, unless a link preview asked. */
export async function openLink(
  code: string,
): Promise<ReferralOpen | { status: "unavailable" | "preview" }> {
  const agent = (await headers()).get("user-agent") ?? "";
  if (/bot|crawl|spider|preview|facebookexternalhit|whatsapp|commish-setup/i.test(agent))
    return { status: "preview" };
  try {
    return await referrals.open(code);
  } catch {
    return { status: "unavailable" };
  }
}

/** Remembers whose link this browser opened, for 30 days, in your own cookie. */
export async function rememberLink(code: string): Promise<void> {
  const jar = await cookies();
  const value = referrals.remember(code, jar.get(REFERRAL_COOKIE)?.value);
  if (value)
    jar.set(REFERRAL_COOKIE, value, {
      httpOnly: true,
      maxAge: REFERRAL_COOKIE_SECONDS,
      path: "/",
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
    });
}
