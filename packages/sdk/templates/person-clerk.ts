import { clerkClient, currentUser } from "@clerk/nextjs/server";
import type { ReferralStripePerson } from "@commish/sdk/referrals";
import type { Person } from "./referrals";
// person:start
/** The person signed in to this request, or null when nobody is. */
export async function signedInPerson(): Promise<Person | null> {
  const user = await currentUser();
  if (!user) return null;
  return { id: user.id, name: user.fullName, createdAt: user.createdAt };
}
// person:end
// stripe:start
/**
 * How Stripe knows one of your people, by your own ID for them. It runs in your
 * webhook, where nobody is signed in. What it returns goes to Stripe, never to Commish.
 * If you keep their Stripe customer ID, return it as `customerId`: it’s surer.
 */
export async function personInStripe(id: string): Promise<ReferralStripePerson | null> {
  const { users } = await clerkClient();
  const user = await users.getUser(id);
  const main = user.emailAddresses.find((address) => address.id === user.primaryEmailAddressId);
  return { email: main?.emailAddress ?? null };
}
// stripe:end
