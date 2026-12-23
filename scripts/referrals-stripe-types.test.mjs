import assert from "node:assert/strict";
import test from "node:test";
import { checkoutUses, compileWithStripe, stripeVersions } from "./fixtures/stripe-types.mjs";

const offline = "the npm registry can’t be reached, so Stripe’s types weren’t checked";
for (const version of Object.keys(stripeVersions))
  test(`Stripe ${version} accepts the fields a friend’s checkout gives back`, async (t) => {
    const said = await compileWithStripe(t, version, {
      "checkout.ts": `import { createReferrals } from "@commish/sdk/referrals";
import Stripe from "stripe";
${checkoutUses(version, (fields) => `await createReferrals().checkout("friend-1", ${fields}, stripe)`)}`,
      // Without this, a wrapper that turns everything into “any” would pass too.
      "wrong.ts": `import { createReferrals } from "@commish/sdk/referrals";
import Stripe from "stripe";
declare const stripe: Stripe;
export const wrong = async () =>
  // @ts-expect-error
  stripe.checkout.sessions.create(await createReferrals().checkout("a", { mode: 5 }));
`,
    });
    if (said === null) return t.skip(offline);
    assert.equal(said, "");
  });
