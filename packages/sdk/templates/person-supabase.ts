import { createClient } from "__AUTH__";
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
