import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { projectParser, withoutTypes } from "../packages/sdk/bin/referrals-source.mjs";
import { referralFiles, referralMarker } from "../packages/sdk/bin/referrals-templates.mjs";
import { startReferralsServer } from "./fixtures/referrals-server.mjs";

const next = fileURLToPath(new URL("../packages/next", import.meta.url));
const require = createRequire(join(next, "package.json"));
const parse = projectParser(next);
const apps = [
  { code: "", app: "app", auth: { kind: "better-auth", path: "lib/auth.ts" }, ownPage: true },
  { code: "src/", app: "src/app", auth: { kind: "clerk" } },
  {
    code: "",
    app: "app/(site)",
    auth: { kind: "supabase", path: "utils/supabase/server.ts" },
    colours: "numbers",
  },
  {
    code: "",
    app: "app",
    auth: {
      kind: "supabase",
      path: "lib/supabase/server.ts",
      admin: { url: "NEXT_PUBLIC_SUPABASE_URL", key: "SUPABASE_SECRET_KEY" },
    },
  },
  { code: "src/", app: "src/app", auth: null, ownPage: true },
];
const render = (options) =>
  referralFiles(
    { typescript: true, appName: 'Mina’s "Notes"', signUpPath: "/sign-up", ...options },
    parse,
  );

test("every kind of app gets complete files that name themselves", () => {
  for (const app of apps)
    for (const typescript of [true, false])
      for (const { path, body } of render({ ...app, typescript })) {
        assert(body.slice(0, 120).includes(referralMarker), path);
        assert.doesNotMatch(body, /__[A-Z_]+__|person:(?:start|end)/, path);
        assert.match(path, typescript ? /\.(?:tsx?|module\.css)$/ : /\.(?:jsx?|module\.css)$/);
        if (!path.endsWith(".css")) assert(parse(body, path), `${path} doesn’t parse`);
      }
});

test("an app’s name can’t break out of its string", () => {
  const appName = `"; process.exit(1); //$& </script>`;
  const [{ body }] = render({ ...apps[4], appName });
  const found = /export const appName = (.*);\n/.exec(body)[1];
  assert.equal(JSON.parse(found.startsWith("'") ? found.slice(1, -1) : found), appName);
});

test("JavaScript gets the same program, with its comments, without the types", () => {
  const typescript = require("typescript");
  const plain = (code) =>
    typescript.transpileModule(code, {
      fileName: "file.tsx",
      compilerOptions: {
        target: "ESNext",
        module: "ESNext",
        jsx: "preserve",
        verbatimModuleSyntax: true,
      },
    }).outputText;
  for (const app of apps) {
    const written = render({ ...app, typescript: true });
    for (const [index, { path, body }] of render({ ...app, typescript: false }).entries()) {
      if (path.endsWith(".css")) continue;
      const strip = (code) =>
        plain(code)
          .replace(/\/\*\*[\s\S]*?\*\/|\/\/.*$/gm, "")
          .replace(/\s+/g, "");
      assert.equal(strip(body), strip(written[index].body), path);
      assert.doesNotMatch(body, /\n{3}|\binterface\b|import type/);
    }
  }
  assert.equal(
    withoutTypes("const a = (b?: string, c = d as List<T>) => e!.f<string>(b!);\n", parse),
    "const a = (b, c = d) => e.f(b);\n",
  );
});

test("the words promise what each kind of reward really brings", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "commish-referrals-words-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { body } = render({ ...apps[3], typescript: false }).find(({ path }) =>
    path.endsWith("words.js"),
  );
  const file = join(root, "words.mjs");
  writeFileSync(file, body.replace(/import \{ appName \}.*/, 'const appName = "Notes";'));
  const { explain } = await import(pathToFileURL(file).href);
  const say = (kind, friendAmount, customerAmount, unitName = null) =>
    explain({ kind, friendAmount, customerAmount, unitName });
  const bill = "Yours comes off your next bill, 30 days after they pay.";
  assert.equal(say("months", 1, 1), `Your friend’s first month is free. ${bill}`);
  assert.equal(
    say("months", 2, 3),
    "Your friend’s first 2 months are free. Yours come off your next bills, 30 days after they pay.",
  );
  assert.equal(say("dollars", 10, 20), `Theirs comes off their bill. ${bill}`);
  assert.equal(
    say("credits", 100, 500),
    "Your friend gets 100 credits when they join. 30 days after they pay, you get 500 credits.",
  );
  assert.equal(
    say("other", 1, 1, "Exports"),
    "Your friend gets an export when they join. 30 days after they pay, you get an export.",
  );
});

test("the TypeScript files pass a strict project’s own check", (t) => {
  const root = mkdtempSync(join(tmpdir(), "commish-referrals-types-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(join(next, "node_modules"), join(root, "node_modules"));
  const write = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  const user = "{ id: string; name: string; createdAt: Date }";
  for (const [index, app] of apps.entries()) {
    for (const { path, body } of render(app)) write(`app-${index}/${path}`, body);
    if (app.auth?.kind === "better-auth")
      write(
        `app-${index}/lib/auth.ts`,
        `export declare const auth: { api: { getSession(input: { headers: Headers }): Promise<{ user: ${user} } | null> }; $context: Promise<{ internalAdapter: { findUserById(id: string): Promise<(${user} & { email: string }) | null> } }> };\n`,
      );
    if (app.auth?.kind === "supabase")
      write(
        `app-${index}/${app.auth.path}`,
        "export declare function createClient(): Promise<{ auth: { getUser(): Promise<{ data: { user: null | { id: string; created_at: string; user_metadata: Record<string, any> } } }> } }>;\n",
      );
  }
  write(
    "ambient.d.ts",
    `declare module "*.module.css" { const styles: Record<string, string>; export default styles; }
declare module "@clerk/nextjs" { export function useAuth(): { userId: string | null | undefined }; }
declare module "@clerk/nextjs/server" { export function currentUser(): Promise<null | { id: string; fullName: string | null; createdAt: number }>;
  type User = { primaryEmailAddressId: string | null; emailAddresses: { id: string; emailAddress: string }[] };
  export function clerkClient(): Promise<{ users: { getUser(id: string): Promise<User> } }>; }
declare module "@supabase/supabase-js" {
  type Answer = { data: { user: { email?: string } }; error: null } | { data: { user: null }; error: Error };
  export function createClient(url: string, key: string, options: object): { auth: { admin: { getUserById(id: string): Promise<Answer> } } }; }\n`,
  );
  // The edits the command makes keep the types of the code around them.
  write(
    "app-0/checkout.ts",
    `import { withReferral } from "./lib/referrals";
type Fields = { mode?: "payment" | "subscription"; customer?: string; payment_method_types?: ("card" | "link")[]; subscription_data?: { trial_period_days?: number } };
declare const stripe: { create(params: Fields): Promise<{ url: string | null }>; create(options?: { timeout?: number }): Promise<{ url: string | null }> };
export const go = async () => (await stripe.create(await withReferral({ mode: "subscription", customer: "cus_1", payment_method_types: ["card"] }, stripe))).url;\n`,
  );
  write(
    "tsconfig.json",
    JSON.stringify({
      include: ["**/*.ts", "**/*.tsx"],
      compilerOptions: {
        strict: true,
        noEmit: true,
        noUnusedLocals: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        verbatimModuleSyntax: true,
        jsx: "preserve",
        module: "ESNext",
        moduleResolution: "Bundler",
        target: "ES2022",
        lib: ["ES2022", "DOM", "DOM.Iterable"],
        types: ["node"],
        skipLibCheck: true,
      },
    }),
  );
  try {
    execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", root], {
      encoding: "utf8",
    });
  } catch (error) {
    assert.fail(error.stdout);
  }
});

test("a theme that keeps colours as bare numbers still gets its colours", () => {
  const css = render(apps[2]).find(({ path }) => path.endsWith(".css")).body;
  assert.match(css, /--rw-bg: hsl\(var\(--card, var\(--background\)\)\);/);
  assert.match(css, /--rw-accent: hsl\(var\(--primary, var\(--foreground\)\)\);/);
  assert.match(css, /--rw-on: hsl\(var\(--primary-foreground, var\(--background\)\)\);/);
  assert.match(css, /--rw-line: hsl\(var\(--border\)\);/);
  assert.doesNotMatch(css, /Canvas\)|hsl\(\)/);
});

/**
 * The written files running in Node, with stand-ins for the parts of Next.js, React
 * and Clerk they import. `next` holds what those stand-ins do.
 */
async function running(t, next, apiUrl, key) {
  const root = mkdtempSync(join(tmpdir(), "commish-referrals-run-"));
  const name = `commish-${randomUUID()}`;
  globalThis[name] = next;
  const before = { ...process.env };
  process.env.COMMISH_REFERRALS_KEY = key;
  process.env.COMMISH_API_URL = apiUrl;
  t.after(() => {
    delete globalThis[name];
    process.env = before;
    rmSync(root, { recursive: true, force: true });
  });
  const stubs = ["cookies", "headers", "after", "useAuth", "useEffect", "signedInPerson"];
  writeFileSync(
    join(root, "stubs.mjs"),
    stubs
      .map((stub) => `export const ${stub} = (...all) => globalThis["${name}"].${stub}(...all);`)
      .join("\n"),
  );
  const sdk = new URL("../packages/sdk/dist/referrals.js", import.meta.url).href;
  const files = render({ ...apps[1], auth: null, typescript: false });
  const clerk = render({ ...apps[1], typescript: false });
  const load = (path, set = files) => {
    const body = set
      .find((file) => file.path.endsWith(path))
      .body.replace(
        /export async function signedInPerson\(\) \{[\s\S]*?\n\}\n/,
        () => `import { signedInPerson } from "./stubs.mjs";\n`,
      )
      .replaceAll('"@commish/sdk/referrals"', JSON.stringify(sdk))
      .replace(/"(?:next\/\w+|react|@clerk\/nextjs)"/g, '"./stubs.mjs"')
      .replace(/"(?:\.\.\/)+lib\/referrals"/, '"./referrals.js.mjs"');
    const file = join(root, `${path.split("/").at(-1)}.mjs`);
    writeFileSync(file, body);
    return pathToFileURL(file).href;
  };
  const referrals = await import(load("lib/referrals.js"));
  /** What the card draws for the person signed in, or null when it draws nothing. */
  const widget = async () => {
    const { body } = files.find(({ path }) => path.endsWith("referrals/referrals.jsx"));
    const file = join(root, "widget.mjs");
    const program = require("typescript").transpileModule(body, {
      compilerOptions: { target: "ESNext", module: "ESNext", jsx: "react", jsxFactory: "h" },
    }).outputText;
    writeFileSync(
      file,
      `const h = (type, props, ...children) => ({ type, props, children });
const styles = {}, Suspense = "suspense", ShareLink = "share";
import { signedInPerson, headers } from "./stubs.mjs";\n${program
        .replace(/signedInPerson,?\s*(?=[^;]*from "(?:\.\.\/)+lib\/referrals")/, "")
        .replace(/import [^;]*"(?:next\/headers|react|\.\/share-link|[^"]*\.css)";/g, "")
        .replace(/"\.\/words"/, JSON.stringify(load("referrals/words.js")))
        .replaceAll('"@commish/sdk/referrals"', JSON.stringify(sdk))
        .replace(/"(?:\.\.\/)+lib\/referrals"/, '"./referrals.js.mjs"')}`,
    );
    const { Referrals } = await import(pathToFileURL(file).href);
    const [loaded] = Referrals({}).children;
    return loaded.type(loaded.props);
  };
  return {
    referrals,
    widget,
    route: await import(load("join/route.js")),
    clerk: await import(load("referral-join.jsx", clerk)),
    /** The Clerk component as a new page load gets it. */
    load: () => import(`${load("referral-join.jsx", clerk)}?${randomUUID()}`),
  };
}
/** One browser's cookies. A page that renders can read them and not change them. */
function cookieJar({ readOnly = false } = {}) {
  const values = new Map();
  return {
    values,
    get: (name) => (values.has(name) ? { value: values.get(name) } : undefined),
    set: (name, value) => values.set(name, value),
    delete: (name) => {
      if (readOnly) throw new Error("Cookies can only be modified in a Route Handler");
      values.delete(name);
    },
  };
}
async function app(t, { readOnly, key = `cm_test_rk_${"k".repeat(43)}` } = {}) {
  const server = await startReferralsServer({ keys: [`cm_test_rk_${"k".repeat(43)}`] });
  if (key.startsWith("cm_live_")) server.allowLiveKey(key, { live: true });
  t.after(server.close);
  const jar = cookieJar({ readOnly });
  const next = {
    // Tests of what happens after a response run it themselves, so none outlives its test.
    after: () => {},
    cookies: async () => jar,
    headers: async () => new Headers(),
    signedInPerson: async () => ({ id: "friend-1", createdAt: new Date() }),
  };
  const files = await running(t, next, server.apiUrl, key);
  const { code } = await files.referrals.referrals.link({ customerId: "customer-1", name: "Mina" });
  await files.referrals.rememberLink(code);
  assert.equal(jar.values.size, 1);
  server.state.requests.length = 0;
  return { ...files, next, jar, server };
}
const free = {
  subscriptions: { list: async () => ({ data: [] }), search: async () => ({ data: [] }) },
};
const paid = {
  id: "evt_1",
  type: "invoice.paid",
  livemode: false,
  data: {
    object: {
      id: "in_1",
      status: "paid",
      amount_paid: 1900,
      currency: "usd",
      parent: { subscription_details: { metadata: { commish_friend: "friend-1" } } },
    },
  },
};

test("each kind of app looks someone up in Stripe’s terms, with nobody signed in", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "commish-referrals-people-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const users = {
    mina: {
      email: "mina@example.com",
      stripeCustomerId: "cus_mina",
      primaryEmailAddressId: "second",
      emailAddresses: [
        { id: "first", emailAddress: "old@example.com" },
        { id: "second", emailAddress: "mina@example.com" },
      ],
    },
    omar: { email: "omar@example.com", primaryEmailAddressId: null, emailAddresses: [] },
  };
  globalThis.peopleStub = {
    users,
    byId: async (id) => users[id] ?? null,
    auth: {
      $context: Promise.resolve({ internalAdapter: { findUserById: async (id) => users[id] } }),
    },
    createClient: (url, key) => {
      if (!url || !key) throw new Error("supabaseKey is required.");
      const getUserById = async (id) =>
        users[id]
          ? { data: { user: users[id] }, error: null }
          : { data: { user: null }, error: new Error("not found") };
      return { auth: { admin: { getUserById } } };
    },
  };
  t.after(() => delete globalThis.peopleStub);
  writeFileSync(
    join(root, "stubs.mjs"),
    `const { auth, byId, createClient } = globalThis.peopleStub;
const none = () => {};
export { auth, createClient };
export const clerkClient = async () => ({ users: { getUser: byId } });
export const cookies = none, headers = none, after = none, currentUser = none;
export const createReferrals = none, REFERRAL_COOKIE = "", REFERRAL_COOKIE_SECONDS = 0;`,
  );
  const lookup = async (index) => {
    const [{ body }] = render({ ...apps[index], typescript: false });
    const file = join(root, `${index}.mjs`);
    writeFileSync(file, body.replace(/ from "[^"]+";/g, ' from "./stubs.mjs";'));
    return (await import(pathToFileURL(file).href)).personInStripe;
  };
  const betterAuth = await lookup(0);
  assert.deepEqual(await betterAuth("mina"), { customerId: "cus_mina", email: "mina@example.com" });
  assert.deepEqual(await betterAuth("omar"), { customerId: null, email: "omar@example.com" });
  assert.equal(await betterAuth("gone"), null);
  const clerk = await lookup(1);
  assert.deepEqual(await clerk("mina"), { email: "mina@example.com" });
  assert.deepEqual(await clerk("omar"), { email: null });
  // Without a secret key, Supabase tells nobody who someone is.
  assert.equal(await (await lookup(2))("mina"), null);
  const supabase = await lookup(3);
  await assert.rejects(supabase("mina"), /supabaseKey is required/);
  const before = { ...process.env };
  t.after(() => {
    process.env = before;
  });
  Object.assign(process.env, { NEXT_PUBLIC_SUPABASE_URL: "http://x", SUPABASE_SECRET_KEY: "k" });
  assert.deepEqual(await supabase("mina"), { email: "mina@example.com" });
  await assert.rejects(supabase("gone"), /not found/);
});

test("a webhook answers first, and the payment is reported after its response", async (t) => {
  const { referrals, next, server } = await app(t);
  const waiting = [];
  next.after = (work) => waiting.push(work);
  await referrals.friendJoined();
  waiting.length = 0;
  server.state.requests.length = 0;
  assert.equal(referrals.referralPayment(paid), undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(server.state.requests, []);
  // What fails is tried again there, where nobody waits.
  server.fail(/payments/, 503);
  await waiting[0]();
  assert.equal(server.state.friends.get("friend-1").status, "waiting");

  const { friends } = server.state;
  friends.get("friend-1").status = "joined";
  next.after = () => {
    throw new Error("`after` was called outside a request scope");
  };
  assert.equal(referrals.referralPayment(paid), undefined);
  while (friends.get("friend-1").status === "joined")
    await new Promise((resolve) => setTimeout(resolve, 10));
});

test("a join that sign-up missed is sent by the checkout, in its one request", async (t) => {
  for (const readOnly of [false, true]) {
    const { referrals, jar, server } = await app(t, { readOnly });
    const fields = await referrals.withReferral({ mode: "subscription" }, free);
    assert.equal(fields.subscription_data.metadata.commish_friend, "friend-1");
    assert(fields.subscription_data.trial_period_days >= 28);
    assert.equal(server.state.requests.length, 1);
    assert.equal(server.state.friends.size, 1);
    assert.equal(jar.values.size, readOnly ? 1 : 0);
  }
});

test("a join counts as done where its cookie can’t be deleted", async (t) => {
  const { referrals, server } = await app(t, { readOnly: true });
  assert.equal(await referrals.friendJoined(), true);
  assert.equal(server.state.friends.size, 1);
});

test("a friend gets a reward of the app’s own right after they join, and once", async (t) => {
  const { referrals, server, next } = await app(t);
  server.state.reward = { kind: "credits", friendAmount: 5, customerAmount: 5, unitName: null };
  const waiting = [];
  next.after = (work) => waiting.push(work);
  await referrals.friendJoined();
  // The response goes out first.
  assert.equal(server.state.requests.at(-1).path, "/api/v1/referrals/friends");
  await Promise.all(waiting.splice(0).map((work) => work()));
  const [{ gift, answers }] = server.state.gifts.values();
  assert.equal(gift.personId, "friend-1");
  // Until the developer writes giveReward, it waits.
  assert.deepEqual(answers, ["not_set_up"]);
  await referrals.friendJoined();
  assert.equal(waiting.length, 0);
});

test("someone who signs up elsewhere is noticed by the route, which says whether it worked", async (t) => {
  const { referrals, route, next, jar, server } = await app(t);
  const post = (site) =>
    route.POST(
      new Request("http://localhost/i/-/join", {
        method: "POST",
        headers: { accept: "application/json", "sec-fetch-site": site },
      }),
      { params: Promise.resolve({ code: "-" }) },
    );
  await post("cross-site");
  assert.equal(server.state.friends.size, 0);
  assert.equal((await post("same-origin")).status, 204);
  assert.equal(server.state.friends.size, 1);
  assert.equal(jar.values.size, 0);

  // Someone with no cookie has nothing to send. One that couldn’t be sent is asked for again.
  assert.equal((await post("same-origin")).status, 204);
  next.signedInPerson = async () => ({ id: "friend-2", createdAt: new Date() });
  await referrals.rememberLink("mina");
  server.fail(/friends/, 503, 3);
  assert.equal((await post("same-origin")).status, 503);
  assert.equal(jar.values.size, 1);
  assert.equal((await post("same-origin")).status, 204);
  assert.equal(server.state.friends.size, 2);
});

test("a failed report is tried once more on each page load, and never in a loop", async (t) => {
  const { clerk, load, next } = await app(t);
  const kept = new Map();
  const sent = [];
  let status = 503;
  t.mock.method(globalThis, "fetch", async (path, { method, keepalive }) => {
    sent.push(`${method} ${path} ${keepalive}`);
    if (!status) throw new TypeError("offline");
    return new Response(null, { status });
  });
  globalThis.sessionStorage = {
    getItem: (name) => kept.get(name) ?? null,
    setItem: (name, value) => kept.set(name, value),
  };
  t.after(() => delete globalThis.sessionStorage);
  next.useEffect = (effect) => effect();
  /** One page load, on which the component renders for each of these people in turn. */
  const visit = async ({ ReferralJoin }, ...people) => {
    sent.length = 0;
    for (const userId of people) {
      next.useAuth = () => ({ userId });
      assert.equal(ReferralJoin(), null);
      await new Promise((resolve) => setTimeout(resolve));
    }
    return [...sent];
  };
  const once = ["POST /i/-/join true"];
  assert.deepEqual(await visit(clerk, undefined, null, "user_1", "user_1", "user_1"), once);
  assert.equal(kept.size, 0);
  status = 0;
  assert.deepEqual(await visit(await load(), "user_1", "user_1"), once);
  assert.equal(kept.size, 0);
  status = 204;
  assert.deepEqual(await visit(await load(), "user_1", "user_1"), once);
  assert.deepEqual(await visit(await load(), "user_1"), []);
  assert.deepEqual(await visit(await load(), "user_2"), once);
});

test("before Go Live nobody notices referrals, and a friend’s link is kept", async (t) => {
  const key = `cm_live_rk_${"k".repeat(43)}`;
  const { referrals, widget, next, jar, server } = await app(t, { key });
  const said = t.mock.method(console, "error", () => {});
  const sent = () => server.state.requests.splice(0).map(({ path }) => path.slice(17));
  const known = server.allowLiveKey(key);
  next.after = (work) => work();

  assert.equal(await widget(), null);
  assert.deepEqual(sent(), ["/customers/friend-1"]);
  assert.deepEqual(await referrals.openLink("mina"), { status: "unavailable" });
  assert.equal(await referrals.friendJoined(), false);
  assert.equal(jar.values.size, 1);
  const fields = { mode: "subscription", success_url: "/" };
  assert.equal(await referrals.withReferral(fields, free), fields);
  assert.equal(jar.values.size, 1);
  // Each was asked for once.
  assert.deepEqual(sent(), ["/opens", "/friends", "/friends"]);
  assert.equal(known.used, true);
  assert.equal(said.mock.callCount(), 0);

  // Pressing the button is all it takes, for the running app and the same browser.
  known.live = true;
  assert.equal((await widget()).type, "section");
  assert.equal((await referrals.openLink("mina")).status, "found");
  assert.equal(await referrals.friendJoined(), true);
  assert.equal(server.state.friends.size, 1);
  assert.equal(jar.values.size, 0);

  // Commish not answering is something else, and the card says so.
  server.fail(/customers/, 503, 3);
  assert.match(JSON.stringify(await widget()), /We couldn’t load your link/);
});
