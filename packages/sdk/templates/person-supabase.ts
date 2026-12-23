import { createClient } from "__AUTH__";
import type { ReferralStripePerson } from "@commish/sdk/referrals";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import type { Person } from "./referrals";
// person:start
/** The person signed in to this request, or null when nobody is. */
export async function signedInPerson(): Promise<Person | null> {
  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  if (!data.user) return null;
  const { id, created_at, user_metadata } = data.user;
  return { id, name: user_metadata?.full_name ?? user_metadata?.name, createdAt: created_at };
}
// person:end
// stripe:start
/**
 * How Stripe knows one of your people, by your own ID for them. It runs in your
 * webhook, where nobody is signed in. What it returns goes to Stripe, never to Commish.
 * If you keep their Stripe customer ID, return it as `customerId`: it’s surer.
 */
export async function personInStripe(id: string): Promise<ReferralStripePerson | null> {
  // Only your secret key may look up someone who isn’t signed in.
  const url = process.env.__SUPABASE_URL__ ?? "";
  const { auth } = createAdminClient(url, process.env.__SUPABASE_KEY__ ?? "", {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data, error } = await auth.admin.getUserById(id);
  if (error) throw error;
  return { email: data.user.email ?? null };
}
// stripe:end
