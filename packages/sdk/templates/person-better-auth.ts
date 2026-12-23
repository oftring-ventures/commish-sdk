import { auth } from "__AUTH__";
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
