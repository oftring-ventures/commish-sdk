import { auth } from "__AUTH__";
import type { ReferralStripePerson } from "@commish/sdk/referrals";
import { headers } from "next/headers";
import type { Person } from "./referrals";
// person:start
/** The person signed in to this request, or null when nobody is. */
export async function signedInPerson(): Promise<Person | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return null;
  const { id, name, createdAt } = session.user;
  return { id, name, createdAt };
}
// person:end
// stripe:start
/**
 * How Stripe knows one of your people, by your own ID for them. It runs in your
 * webhook, where nobody is signed in. What it returns goes to Stripe, never to Commish.
 */
export async function personInStripe(id: string): Promise<ReferralStripePerson | null> {
  const { internalAdapter } = await auth.$context;
  const user = await internalAdapter.findUserById(id);
  if (!user) return null;
  // Better Auth’s Stripe plugin keeps the customer ID with the user.
  const { stripeCustomerId } = user as { stripeCustomerId?: string | null };
  return { customerId: stripeCustomerId ?? null, email: user.email };
}
// stripe:end
