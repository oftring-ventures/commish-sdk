import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { projectParser } from "../packages/sdk/bin/referrals-source.mjs";
import { referralFiles } from "../packages/sdk/bin/referrals-templates.mjs";
import { checkoutUses, compileWithStripe, stripeVersions } from "./fixtures/stripe-types.mjs";

const offline = "the npm registry can’t be reached, so Stripe’s types weren’t checked";
const next = fileURLToPath(new URL("../packages/next", import.meta.url));
const [written] = referralFiles(
  { typescript: true, code: "", app: "app", appName: "Notes", signUpPath: "/", auth: null },
  projectParser(next),
);
for (const version of Object.keys(stripeVersions))
  test(`Stripe ${version} accepts the fields a friend’s checkout gives back`, async (t) => {
    const said = await compileWithStripe(t, version, {
      "checkout.ts": `import { createReferrals } from "@commish/sdk/referrals";
import Stripe from "stripe";
${checkoutUses(version, (fields) => `await createReferrals().checkout("friend-1", ${fields}, stripe)`)}`,
      "referrals.ts": written.body,
      "next.d.ts": `declare module "next/server" { export function after(work: () => unknown): void }
declare module "next/headers" {
  type Jar = {
    get(name: string): { value: string } | undefined;
    set(name: string, value: string, options: object): void;
    delete(name: string): void;
  };
  export function cookies(): Promise<Jar>;
  export function headers(): Promise<Headers>;
}
`,
      "app.ts": `import Stripe from "stripe";
import { withReferral } from "./referrals";
${checkoutUses(version, (fields) => `await withReferral(${fields}, stripe)`)}`,
      // Without this, a wrapper that turns everything into “any” would pass too.
      "wrong.ts": `import { createReferrals } from "@commish/sdk/referrals";
import Stripe from "stripe";
declare const stripe: Stripe;
export const wrong = async () =>
  // @ts-expect-error
  stripe.checkout.sessions.create(await createReferrals().checkout("a", { mode: 5 }));
const paid = { friendId: "a", paymentId: "in_1", paidAt: new Date(), sameCard: null };
export const right = () =>
  createReferrals().payment({ ...paid, amount: 1900, currency: "usd" });
export const incomplete = () => [
  // @ts-expect-error
  createReferrals().payment({ ...paid, amount: 1900 }),
  // @ts-expect-error
  createReferrals().payment({ ...paid, currency: "usd" }),
  // @ts-expect-error
  createReferrals().refund({ friendId: "a", paymentId: "in_1" }),
];
`,
    });
    if (said === null) return t.skip(offline);
    assert.equal(said, "");
  });
