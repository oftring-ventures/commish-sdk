// Added by “commish add passes”. It’s yours: change anything here.
import { passes, type RedeemedPass } from "@commish/sdk/passes";

/**
 * Gives your customer what their pass says: `pass.gives`, until `pass.until`, or for good
 * when that is null. It can be called twice for the same pass. Save `pass.id` in the same
 * step, and give nothing when it’s already there.
 */
export async function givePass(pass: RedeemedPass, customerId: string): Promise<void> {
  // commish:fill-in  Give this customer their plan here, then delete these two lines.
  throw new Error(`givePass isn’t written yet. Customer ${customerId} gets ${pass.gives}.`);
}

/** Your own ID for whoever is signed in to this request, or null when nobody is. */
export async function signedInCustomer(): Promise<string | null> {
  __SIGNED_IN__;
}

/**
 * Uses the pass someone arrived with. It’s “nothing” when it is over, when another customer
 * used it, or when they took more than ten minutes to sign in. The button on their pass
 * brings them back with a new one.
 */
export async function usePass(ticket: string): Promise<"given" | "signed_out" | "nothing"> {
  const customerId = await signedInCustomer();
  if (!customerId) return "signed_out";
  const pass = await passes.redeem(ticket, customerId);
  if (!pass) return "nothing";
  await givePass(pass, customerId);
  return "given";
}
