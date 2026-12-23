import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  changedLines,
  editBetterAuth,
  editCheckout,
  editLayout,
  editSettingsPage,
  editSupabaseRoute,
  editWebhook,
  webhookSecretName,
} from "../packages/sdk/bin/referrals-edits.mjs";
import { projectParser } from "../packages/sdk/bin/referrals-source.mjs";

const parse = projectParser(fileURLToPath(new URL("../packages/next", import.meta.url)));
const run = (edit, path, code) => {
  const program = parse(code, path);
  assert(program, `${path} doesn’t parse`);
  return edit({
    code,
    path,
    program,
    parse,
    lib: "lib/referrals.ts",
    component: "components/referrals/referral-join",
  });
};
/** Each accepted shape changes once, exactly as written here, and then never again. */
const accepts = (edit, path, before, after) => {
  const answer = run(edit, path, before);
  assert.equal(answer.status, "changed", before);
  assert.equal(answer.code, after);
  assert.deepEqual(run(edit, path, after), { status: "present" });
};
const refuses = (edit, path, shapes) => {
  for (const code of shapes) assert.equal(run(edit, path, code).status, "unrecognized", code);
};

const auth = "lib/auth.ts";
test("Better Auth gets a hook, wherever its options stand", () => {
  accepts(
    editBetterAuth,
    auth,
    `import { betterAuth } from "better-auth";

export const auth = betterAuth({
  database: db,
  plugins: [nextCookies()],
});
`,
    `import { betterAuth } from "better-auth";

export const auth = betterAuth({
  database: db,
  plugins: [nextCookies()],
  databaseHooks: {
    user: {
      create: {
        // Counts a friend who came from a customer’s link.
        after: async (user) => {
          const { friendJoined } = await import("./referrals");
          await friendJoined(user);
        },
      },
    },
  },
});
`,
  );
  accepts(
    editBetterAuth,
    auth,
    `import { betterAuth } from 'better-auth'
export const auth = betterAuth({
\tdatabaseHooks: {
\t\tuser: { create: { before } },
\t},
})
`,
    `import { betterAuth } from 'better-auth'
export const auth = betterAuth({
\tdatabaseHooks: {
\t\tuser: { create: { before, after: async (user) => {
\t\t\t\tconst { friendJoined } = await import('./referrals')
\t\t\t\tawait friendJoined(user)
\t\t\t} } },
\t},
})
`,
  );
  accepts(
    editBetterAuth,
    auth,
    `import { betterAuth } from "better-auth";\nexport const auth = betterAuth({});\n`,
    `import { betterAuth } from "better-auth";
export const auth = betterAuth({
  databaseHooks: {
    user: {
      create: {
        // Counts a friend who came from a customer’s link.
        after: async (user) => {
          const { friendJoined } = await import("./referrals");
          await friendJoined(user);
        },
      },
    },
  },
});
`,
  );
});
test("a comment stays with its option, and Windows line ends stay", () => {
  const { code } = run(
    editBetterAuth,
    auth,
    `import { betterAuth } from "better-auth";\r\nexport const auth = betterAuth({\r\n  database: db, // ours\r\n});\r\n`,
  );
  assert.match(
    code,
    /betterAuth\(\{\r\n {2}databaseHooks: \{[\s\S]*\},\r\n {2}database: db, \/\/ ours\r\n/,
  );
  assert.doesNotMatch(code, /[^\r]\n/);
});
test("Better Auth options we can’t be sure of are left alone", () => {
  const all = (options, before = "") =>
    `import { betterAuth } from "better-auth";\n${before}export const auth = betterAuth(${options});\n`;
  refuses(editBetterAuth, auth, [
    all("options", "const options = {};\n"),
    all("{ ...shared }"),
    all("{ databaseHooks }"),
    all("{ databaseHooks: { ...hooks } }"),
    all("{ databaseHooks: { user: { create: { after: welcome } } } }"),
    all("{ databaseHooks: { user: { create: { async after(user) {} } } } }"),
    all("{ ['databaseHooks']: {} }"),
    all("{}, extra"),
    all("{ a: 1 }", "const friendJoined = 1;\n"),
    `${all("{}")}export const other = betterAuth({});\n`,
    `import { betterAuth } from "./ours";\nexport const auth = betterAuth({});\n`,
  ]);
});

const confirm = "app/auth/confirm/route.ts";
test("Supabase’s own routes report a friend once they are signed in", () => {
  accepts(
    editSupabaseRoute,
    confirm,
    `import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'

export async function GET(request: Request) {
  if (token_hash && type) {
    const supabase = await createClient()

    const { error } = await supabase.auth.verifyOtp({ type, token_hash })
    if (!error) {
      redirect(next)
    }
  }
  redirect('/error')
}
`,
    `import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import { friendJoined } from '../../../lib/referrals'

export async function GET(request: Request) {
  if (token_hash && type) {
    const supabase = await createClient()

    const { error } = await supabase.auth.verifyOtp({ type, token_hash })
    if (!error) {
      // Counts a friend who came from a customer’s link.
      await friendJoined((await supabase.auth.getUser()).data.user)
      redirect(next)
    }
  }
  redirect('/error')
}
`,
  );
  const body = (inside) =>
    `import { x } from "y";\nexport async function GET() {\n  ${inside}\n}\n`;
  refuses(editSupabaseRoute, confirm, [
    body("await supabase.auth.exchangeCodeForSession(code);"),
    body(
      "const result = await supabase.auth.exchangeCodeForSession(code);\n  if (!result.error) { go(); }",
    ),
    body(
      "const { error } = await supabase.auth.exchangeCodeForSession(code);\n  if (error) { go(); }",
    ),
    body(
      "const { error } = await supabase.auth.exchangeCodeForSession(code);\n  log();\n  if (!error) { go(); }",
    ),
    body(
      "const { error } = await supabase.auth.exchangeCodeForSession(code);\n  if (!error) go();",
    ),
    body(
      "const { error } = await make().auth.exchangeCodeForSession(code);\n  if (!error) { go(); }",
    ),
    `export const runtime = "edge";\n${body("const { error } = await supabase.auth.exchangeCodeForSession(code);\n  if (!error) { go(); }")}`,
  ]);
});

test("the layout gets one small component inside Clerk’s provider", () => {
  accepts(
    editLayout,
    "app/layout.tsx",
    `import "./globals.css";

export default function Layout({ children }) {
  return (
    <html lang="en">
      <body className="a">
        <ClerkProvider>
          {children}
        </ClerkProvider>
      </body>
    </html>
  );
}
`,
    `import "./globals.css";
import { ReferralJoin } from "../components/referrals/referral-join";

export default function Layout({ children }) {
  return (
    <html lang="en">
      <body className="a">
        <ClerkProvider>
          {children}
          <ReferralJoin />
        </ClerkProvider>
      </body>
    </html>
  );
}
`,
  );
  const { code } = run(
    editLayout,
    "app/layout.tsx",
    "export default ({ children }) => <ClerkProvider><html><body>{children}</body></html></ClerkProvider>;\n",
  );
  assert.match(code, /^import .*;\n.*\{children\}<ReferralJoin \/><\/body>/);
  refuses(editLayout, "app/layout.tsx", [
    `"use client";\nexport default ({ children }) => <ClerkProvider><html><body>{children}</body></html></ClerkProvider>;\n`,
    // Somewhere else then, and outside of it Clerk’s hook throws on every page.
    "export default ({ children }) => <html><body>{children}</body></html>;\n",
    "export default ({ children }) => <html><body><ClerkProvider><Nav /></ClerkProvider><ClerkProvider>{children}</ClerkProvider></body></html>;\n",
    "export default ({ children }) => <Shell>{children}</Shell>;\n",
    "export default ({ a }) => a ? <ClerkProvider><html><body>1</body></html></ClerkProvider> : <html><body>2</body></html>;\n",
    "export default () => <ClerkProvider><html><body /></html></ClerkProvider>;\n",
  ]);
});

const settings = "app/settings/page.tsx";
test("a settings page gets the widget at its end", () => {
  accepts(
    editSettingsPage,
    settings,
    `import { redirect } from "next/navigation"; // away
export default async function Settings() {
  const user = await me();
  if (!user) return redirect("/");
  const rows = list.map((item) => { return <p key={item}>{item}</p>; });
  return (
    <main>
      <h1>Settings</h1>
    </main>
  );
}
`,
    `import { redirect } from "next/navigation"; // away
import { Referrals } from "../../components/referrals/referral-join";
export default async function Settings() {
  const user = await me();
  if (!user) return redirect("/");
  const rows = list.map((item) => { return <p key={item}>{item}</p>; });
  return (
    <main>
      <h1>Settings</h1>
      <Referrals />
    </main>
  );
}
`,
  );
  refuses(editSettingsPage, settings, [
    `"use client";\nexport default function P() { return <main>a</main>; }\n`,
    "export default function P() { return <Tabs>a</Tabs>; }\n",
    "export default function P({ a }) { if (a) return <p>1</p>; return <main>a</main>; }\n",
    "export default function P({ a }) { return a ? <main>a</main> : <main>b</main>; }\n",
    "export default connect(P);\n",
    `import { Referrals } from "./other";\nexport default function P() { return <main>{Referrals}</main>; }\n`,
  ]);
});

test("only the branch for someone who is signed in gets the widget, on a page made for them", () => {
  const page = (inside, head = "") =>
    `${head}export default async function P({ user }) {\n  ${inside}\n  return <main>a</main>;\n}\n`;
  for (const code of [
    page("if (!user) redirect('/');"),
    page("if (!user) { log(); redirect('/'); }"),
    page("if (user === null || !user.id) { return null; }"),
    page("if (user) { log(); } else { notFound(); }"),
    page("user || redirect('/');"),
    page("await requireUser();", 'export const runtime = "nodejs";\n'),
  ])
    assert.equal(run(editSettingsPage, settings, code).status, "changed", code);
  refuses(editSettingsPage, settings, [
    page("if (!user) return <p>Sign in</p>;"),
    // Here the last line is what everyone who isn’t signed in gets.
    page("if (user) redirect('/home');"),
    page("if (user) return <Account />;"),
    page("if (user) return redirect('/home');"),
    page("user && redirect('/home');"),
    page("if (user && user.id) { return null; }"),
    "export default function P({ user }) {\n  if (user) { return <main>a</main>; }\n}\n",
    "export default function P({ user }) {\n  if (user) { return <main>a</main>; } else { return <p>b</p>; }\n}\n",
    page("", 'export const runtime = "edge";\n'),
    page("", 'export const dynamic = "force-static";\n'),
    page("", '"use cache";\n'),
    page('"use cache: private";'),
  ]);
});

const webhook = "app/api/stripe/route.ts";
test("a Stripe webhook reports the event right after its signature is checked", () => {
  const head = `import Stripe from "stripe";
import { stripe } from "@/lib/stripe";

export async function POST(request: Request) {
  const body = await request.text();
  const signature = request.headers.get("stripe-signature")!;
`;
  accepts(
    editWebhook,
    webhook,
    `${head}
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, signature, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch {
    return new Response("Bad signature", { status: 400 });
  }

  switch (event.type) {}
  return Response.json({ received: true });
}
`,
    `${head.replace('stripe";\n\n', 'stripe";\nimport { referralPayment } from "../../../lib/referrals";\n\n')}
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, signature, process.env.STRIPE_WEBHOOK_SECRET!);
    referralPayment(event, stripe);
  } catch {
    return new Response("Bad signature", { status: 400 });
  }

  switch (event.type) {}
  return Response.json({ received: true });
}
`,
  );
  const { code } = run(
    editWebhook,
    webhook,
    `${head}  try {\n    const event = (await getStripe().webhooks.constructEventAsync(body, signature, secret)) as Stripe.Event;\n    handle(event);\n  } catch (error) { console.log(error); }\n}\n`,
  );
  assert.match(code, /as Stripe\.Event;\n {4}referralPayment\(event, getStripe\(\)\);\n {4}handle/);
  const body = (inside) => `${head}  ${inside}\n}\n`;
  const check = "stripe.webhooks.constructEvent(body, signature, secret)";
  // Whatever follows, the line behind the check is reached by every signed event.
  for (const inside of [
    `let event;\n  try {\n    event = ${check};\n    if (event.type !== "a") return ok;\n  } catch (error) { console.log(error); }`,
    `let event;\n  try {\n    event = ${check}; // signed\n  } catch { return no; } finally { done(); }`,
    `if (!signature) return no;\n  const event = ${check};\n  return ok;`,
  ]) {
    const edited = run(editWebhook, webhook, body(inside));
    assert.equal(edited.status, "changed", inside);
    assert.match(edited.code, /secret\);(?: \/\/ signed)?\n +referralPayment\(event, stripe\);\n/);
  }
  const arrow = body(`const event = ${check};`).replace(
    "async function POST(request: Request)",
    "const POST = async (request: Request) =>",
  );
  assert.equal(run(editWebhook, webhook, arrow).status, "changed");
  refuses(editWebhook, webhook, [
    body(`return handle(${check});`),
    body(`const { type } = ${check};`),
    body(`if (on) {\n    const event = ${check};\n    handle(event);\n  }`),
    body(`for (const secret of secrets) {\n    const event = ${check};\n    handle(event);\n  }`),
    body(`try {\n    go();\n  } catch {\n    const event = ${check};\n  }`),
    body(`return ok;\n  const event = ${check};`),
    body(`later(async () => {\n    const event = ${check};\n  });`),
    body(`const event = ${check}, type = event.type;`),
    body("const event = stripe.webhooks.constructEventAsync(body, signature, secret);"),
    body(`const event = ${check};`).replace("POST", "PUT"),
    body(`const event = ${check};`).replace("export ", ""),
    body(`const event = ${check}; if (event) { again(${check}); }`),
    body("const event = Stripe.webhooks.constructEvent(body, signature, secret);"),
    body("const event = this.stripe.webhooks.constructEvent(body, signature, secret);"),
    `import { stripe } from "s";\nfunction read(body) {\n  const event = ${check};\n  return event;\n}\n`,
    `export const runtime = "edge";\n${body(`const event = ${check};`)}`,
    body(`const event = ${check}; const referralPayment = 1;`),
  ]);
});
test("the webhook’s secret is known by its variable only", () => {
  const name = (secret) =>
    webhookSecretName(parse(`stripe.webhooks.constructEvent(a, b, ${secret});`, "a.ts"));
  assert.equal(name("process.env.STRIPE_WEBHOOK_SECRET!"), "STRIPE_WEBHOOK_SECRET");
  assert.equal(name("process.env.HOOK as string"), "HOOK");
  assert.equal(name('"whsec_123"'), null);
  assert.equal(name("secret"), null);
});

const checkout = "app/pricing/actions.ts";
test("only a subscription’s Checkout is wrapped", () => {
  accepts(
    editCheckout,
    checkout,
    `"use server";

import { stripe } from "@/lib/stripe";

export async function buy() {
  await stripe.checkout.sessions.create({ mode: "payment", line_items });
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    line_items,
  });
}
`,
    `"use server";

import { stripe } from "@/lib/stripe";
import { withReferral } from "../../lib/referrals";

export async function buy() {
  await stripe.checkout.sessions.create({ mode: "payment", line_items });
  const session = await stripe.checkout.sessions.create(await withReferral({
    mode: "subscription",
    line_items,
  }, stripe));
}
`,
  );
  const body = (inside, kind = "async ") =>
    `import { stripe } from "s";\nexport ${kind}function buy(fields) {\n  ${inside}\n}\n`;
  refuses(editCheckout, checkout, [
    body("return stripe.checkout.sessions.create(fields);"),
    body("return stripe.checkout.sessions.create({ ...fields });"),
    body("return stripe.checkout.sessions.create({ mode });"),
    body('return stripe.checkout.sessions.create({ mode: "payment" });'),
    body('return stripe.checkout.sessions.create({ mode: "subscription" });', ""),
    body('return this.stripe.checkout.sessions.create({ mode: "subscription" });'),
  ]);
});

test("a second checkout in a file that already wraps one is found too", () => {
  const file = (first, second, more = "") =>
    `import { stripe } from "s";
import { withReferral } from "../../lib/referrals";

export async function monthly(fields) {
  ${first}
}
export async function yearly(fields) {
  ${second}
}
${more}`;
  const create = (fields) => `return stripe.checkout.sessions.create(${fields});`;
  const wrapped = create('await withReferral({ mode: "subscription", line_items }, stripe)');
  const plain = create('{ mode: "subscription", line_items }');
  accepts(editCheckout, checkout, file(wrapped, plain), file(wrapped, wrapped));
  accepts(editCheckout, checkout, file(plain, wrapped), file(wrapped, wrapped));

  // Wrapped in some other way, so nothing is left to do.
  const before = `const params = await withReferral({ mode: "subscription" }, stripe);\n  `;
  const helper =
    'const fieldsFor = (plan) => withReferral({ mode: "subscription", ...plan }, stripe);\n';
  for (const code of [
    file(wrapped, `${before}${create("params")}`),
    file(wrapped, `${before}${create("{ ...params, locale }")}`),
    file(
      wrapped,
      `let params;\n  params = await withReferral(fields, stripe);\n  ${create("params")}`,
    ),
    file(wrapped, create("await fieldsFor(plan)"), helper),
    file(wrapped, create("fields"), "yearly(await withReferral(plan, stripe));\n"),
    file(wrapped, create('{ mode: "payment" }')),
  ])
    assert.deepEqual(run(editCheckout, checkout, code), { status: "present" }, code);

  // Not wrapped, and not a shape that can be edited, so it is said instead.
  for (const code of [
    file(wrapped, create("fields")),
    file(wrapped, create("")),
    file(wrapped, `const params = { mode: "subscription" };\n  ${create("params")}`),
    file(`${before}${create("params")}`, `const params = plan();\n  ${create("params")}`),
  ]) {
    const answer = run(editCheckout, checkout, code);
    assert.equal(answer.status, "unrecognized", code);
    assert.match(answer.why, /^Another checkout in this file is wrapped already/);
  }
});

test("a checkout with an idempotency key is left alone, and says why", () => {
  const body = (options) =>
    `import { stripe } from "s";\nexport async function buy(id, options) {\n  return stripe.checkout.sessions.create({ mode: "subscription", line_items }${options});\n}\n`;
  for (const [options, says] of [
    [
      ", { idempotencyKey: id }",
      /^It passes an idempotencyKey\. .* differ between two clicks, .* new key for each click\.$/,
    ],
    [', { "idempotencyKey": id, timeout: 5 }', /^It passes/],
    [", options", /^It may pass/],
    [", { ...options }", /^It may pass/],
  ]) {
    const answer = run(editCheckout, checkout, body(options));
    assert.equal(answer.status, "unrecognized", options);
    assert.match(answer.why, says);
  }
  for (const options of ["", ", { timeout: 5 }", ', { stripeAccount: "acct_1" }'])
    assert.equal(run(editCheckout, checkout, body(options)).status, "changed", options);
});

test("a change is shown as the lines it adds and takes away", () => {
  assert.deepEqual(changedLines("a\nb\nc\n", "a\nx\ny\nb\nd\n"), [
    ["+", 2, "x"],
    ["+", 3, "y"],
    ["-", 3, "c"],
    ["+", 5, "d"],
  ]);
  assert.deepEqual(changedLines("a\n", "a\n"), []);
});
