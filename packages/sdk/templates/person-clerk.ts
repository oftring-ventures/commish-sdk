import { currentUser } from "@clerk/nextjs/server";
import type { Person } from "./referrals";
// person:start
/** The person signed in to this request, or null when nobody is. */
export async function signedInPerson(): Promise<Person | null> {
  const user = await currentUser();
  if (!user) return null;
  return { id: user.id, name: user.fullName, createdAt: user.createdAt };
}
// person:end
