import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { passFiles, passMarker } from "../packages/sdk/bin/passes-project.mjs";
import { projectParser } from "../packages/sdk/bin/referrals-source.mjs";
import { startPassesServer } from "./fixtures/passes-server.mjs";

const next = fileURLToPath(new URL("../packages/next", import.meta.url));
const require = createRequire(join(next, "package.json"));
const parse = projectParser(next);
const apps = [
  { code: "", app: "app", auth: { kind: "better-auth", path: "lib/auth.ts" } },
  { code: "src/", app: "src/app", auth: { kind: "clerk" } },
  { code: "", app: "app/(site)", auth: { kind: "supabase", path: "utils/supabase/server.ts" } },
  { code: "src/", app: "src/app", auth: null },
];
const render = (options) =>
  passFiles({ typescript: true, signUpPath: "/sign-up", ...options }, parse);
function folder(t, name) {
  const root = mkdtempSync(join(tmpdir(), `commish-passes-${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
    return pathToFileURL(join(root, path)).href;
  };
  return { root, write };
}

test("every kind of app gets complete files that name themselves", () => {
  for (const app of apps)
    for (const typescript of [true, false])
      for (const { path, body } of render({ ...app, typescript })) {
        assert.equal(body.slice(0, 120).includes(passMarker), true, path);
        assert.doesNotMatch(body, /__[A-Z_]+__|;;/, path);
        assert.match(path, typescript ? /\.tsx?$/ : /\.jsx?$/);
        assert.equal(Boolean(parse(body, path)), true, `${path} doesn’t parse`);
        // A directive only counts at the very top.
        if (path.includes("components/")) assert.match(body, /^"use client";\n/);
        if (!typescript) assert.doesNotMatch(body, /RedeemedPass|: string|Promise</, path);
      }
  // A folder name is the project's own, and can hold anything a string can't.
  const arrival = (signUpPath) => render({ ...apps[3], signUpPath })[2].body;
  assert.match(arrival('/"$&/x'), /^const signUpPath: string = "\/\\"\$&\/x";$/m);
  assert.doesNotMatch(arrival("/join"), /commish:fill-in/);
  assert.match(
    arrival("/"),
    /commish:fill-in {2}Put the page.*\nconst signUpPath: string = "\/";\n/,
  );
});

test("the TypeScript files pass a strict project’s own check", (t) => {
  const { root, write } = folder(t, "types");
  symlinkSync(join(next, "node_modules"), join(root, "node_modules"));
  for (const [index, app] of apps.entries())
    for (const { path, body } of render(app)) write(`app-${index}/${path}`, body);
  write(
    "app-0/lib/auth.ts",
    "export declare const auth: { api: { getSession(input: { headers: Headers }): Promise<{ user: { id: string } } | null> } };\n",
  );
  write(
    "app-2/utils/supabase/server.ts",
    "export declare function createClient(): Promise<{ auth: { getUser(): Promise<{ data: { user: null | { id: string } } }> } }>;\n",
  );
  write(
    "ambient.d.ts",
    `declare module "@clerk/nextjs/server" { export function auth(): Promise<{ userId: string | null }>; }\n`,
  );
  const compilerOptions = {
    strict: true,
    noEmit: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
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
  };
  write("tsconfig.json", JSON.stringify({ include: ["**/*.ts", "**/*.tsx"], compilerOptions }));
  try {
    execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", root], {
      encoding: "utf8",
    });
  } catch (error) {
    assert.fail(error.stdout);
  }
});

/** The written files running in Node: the server's part, and one browser that visits it. */
async function running(t) {
  const { write } = folder(t, "run");
  const name = `commish-${randomUUID()}`;
  const key = `cm_pass_${"k".repeat(43)}`;
  const commish = await startPassesServer();
  const before = { ...process.env };
  process.env.COMMISH_PASSES_KEY = key;
  process.env.COMMISH_API_URL = `${commish.origin}/api/v1`;
  t.after(async () => {
    process.env = before;
    delete globalThis[name];
    await commish.close();
  });
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  await fetch(`${commish.origin}/api/cli/passes/app`, {
    method: "POST",
    headers,
    body: JSON.stringify({ project: "Driftnote" }),
  });
  const world = {
    customer: null,
    given: [],
    broken: false,
    pathname: "/",
    effects: [],
    layouts: [],
  };
  const went = [];
  world.router = { push: (path) => went.push(path), refresh: () => went.push("refresh") };
  globalThis[name] = world;
  const files = render({ ...apps[3], typescript: false });
  const file = (part) => files.find(({ path }) => path.includes(part)).body;
  const sdk = new URL("../packages/sdk/dist/passes.js", import.meta.url).href;
  const own = `globalThis[${JSON.stringify(name)}]`;
  const lib = file("lib/passes")
    .replace("@commish/sdk/passes", sdk)
    .replace(/ {2}\/\/ commish:fill-in {2}Give[^\n]*\n[^\n]*\n/, () => {
      return `  if (${own}.broken) throw new Error("no database");\n  ${own}.given.push([pass, customerId]);\n`;
    })
    .replace(/ {2}\/\/ commish:fill-in {2}Return[^\n]*\n[^\n]*\n/, () => {
      return `  return ${own}.customer;\n`;
    });
  assert.doesNotMatch(lib, /commish:fill-in/);
  write("lib.mjs", lib);
  const route = await import(
    write("route.mjs", file("api/pass").replace(/"[^"]*lib\/passes"/, '"./lib.mjs"'))
  );
  write(
    "stubs.mjs",
    `const world = ${own};
export const usePathname = () => world.pathname;
export const useRouter = () => world.router;
export const Suspense = null;
export const useLayoutEffect = (effect) => world.layouts.push(effect);
export const useEffect = (effect) => world.effects.push(effect);\n`,
  );
  const component = write(
    "arrival.mjs",
    file("components/")
      .replace(/"(?:next\/navigation|react)"/g, '"./stubs.mjs"')
      .replace("againMs = 5_000", "againMs = 60")
      .replace(/\(\s*<Suspense fallback=\{null\}>\s*<Arrival \/>\s*<\/Suspense>\s*\)/, "Arrival()"),
  );
  const store = new Map();
  const asked = [];
  const post = async (path, { method, body, redirect }) => {
    // Whoever is in the way must not get the pass.
    assert.equal(redirect, "manual");
    const stopped = world.guard?.(path);
    if (stopped) return stopped;
    assert.match(path, /^\/api\/pass\/?$/);
    const request = new Request(`https://driftnote.app${path}`, {
      method,
      body,
      headers: { "sec-fetch-site": "same-origin" },
    });
    const response = await route.POST(request);
    asked.push(response.status);
    return response;
  };
  // Only what comes from the page goes to the app. The app's own request goes out.
  const real = globalThis.fetch;
  const fetches = (url, init) => (String(url).startsWith("/") ? post(url, init) : real(url, init));
  let address = "";
  // Next.js only takes note of a change that comes without its own state.
  let noted = "";
  const nextState = { __NA: true };
  const replaceState = (state, _, url) => {
    address = String(url);
    if (state === null) noted = address;
    else assert.equal(state, nextState);
  };
  /** Opens a page in one of this browser's tabs. Answers with the address it then shows. */
  async function visit(path, { twice = false, during } = {}) {
    address = noted = `https://driftnote.app${path}`;
    const browser = {
      window: {
        get location() {
          return { href: address };
        },
        history: { state: nextState, replaceState },
      },
      localStorage: {
        getItem: (item) => store.get(item) ?? null,
        setItem(item, value) {
          if (world.full) throw new Error("QuotaExceededError");
          store.set(item, value);
        },
        removeItem: (item) => store.delete(item),
      },
      document: { hidden: false },
      fetch: fetches,
    };
    let leave = [];
    const saved = Object.keys(browser).map((item) => [
      item,
      Object.getOwnPropertyDescriptor(globalThis, item),
    ]);
    for (const [item, value] of Object.entries(browser))
      Object.defineProperty(globalThis, item, { value, configurable: true, writable: true });
    try {
      world.pathname = new URL(address).pathname;
      world.effects.length = world.layouts.length = 0;
      const { PassArrival } = await import(`${component}?${randomUUID()}`);
      assert.equal(PassArrival(), null);
      const [effect] = world.effects;
      const count = asked.length;
      // What the effects of the app's own components can read, before this one's.
      world.layouts[0]();
      assert.doesNotMatch(address, /pass=[\w-]{43}/);
      leave = [effect()];
      if (twice) {
        leave.pop()();
        leave.push(effect());
      }
      // Everything it does is done once nothing has changed for a while.
      for (let quiet = 0, last = count; quiet < 5; quiet += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (asked.length !== last) [quiet, last] = [0, asked.length];
      }
      await during?.();
      assert.equal(noted, address, "Next.js knows another address");
    } finally {
      for (const end of leave) end();
      for (const [item, descriptor] of saved)
        if (descriptor) Object.defineProperty(globalThis, item, descriptor);
        else delete globalThis[item];
    }
    return address.replace("https://driftnote.app", "");
  }
  const pass = { id: `pas_${"1".repeat(32)}`, gives: "Driftnote Pro", months: 12 };
  return { commish, world, went, visit, store, asked, route, pass };
}

test("someone signed in gets their gift at once, and the address is clean again", async (t) => {
  const { commish, world, went, visit, store, asked, pass } = await running(t);
  world.customer = "user_42";
  const ticket = commish.press(pass);
  // React runs an effect twice while you develop.
  assert.equal(await visit(`/?ref=x&pass=${ticket}#top`, { twice: true }), "/?ref=x#top");
  assert.equal(world.given.length, 1);
  assert.deepEqual(world.given[0], [{ ...pass, until: null }, "user_42"]);
  assert.deepEqual([went, store.size, asked], [["refresh"], 0, [200]]);
  // Later pages have nothing to ask.
  await visit("/notes");
  assert.deepEqual(asked, [200]);
});

test("someone new signs up first, even in another tab, and then gets it", async (t) => {
  const { commish, world, went, visit, store, pass } = await running(t);
  assert.equal(await visit(`/?pass=${commish.press(pass)}`), "/");
  assert.deepEqual(went, ["/sign-up"]);
  // Not sent there twice: they may want to read something first.
  await visit("/sign-up");
  await visit("/pricing");
  assert.deepEqual([went, world.given.length], [["/sign-up"], 0]);
  world.customer = "user_43";
  await visit("/welcome");
  assert.deepEqual([went, world.given.length, store.size], [["/sign-up", "refresh"], 1, 0]);
});

test("someone who signs in on the same page gets it without opening another", async (t) => {
  const { commish, world, went, visit, store, asked, pass } = await running(t);
  await visit(`/?pass=${commish.press(pass)}`, {
    async during() {
      assert.deepEqual([went, world.given.length], [["/sign-up"], 0]);
      world.customer = "user_44";
      for (let n = 0; n < 100 && !world.given.length; n += 1)
        await new Promise((resolve) => setTimeout(resolve, 10));
      const count = asked.length;
      // It's done, so it stops looking.
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(asked.length, count);
    },
  });
  assert.deepEqual([went, world.given.length, store.size], [["/sign-up", "refresh"], 1, 0]);
});

test("a browser that keeps nothing still gives what the pass says", async (t) => {
  const { commish, world, went, visit, asked, pass } = await running(t);
  Object.assign(world, { customer: "user_45", full: true });
  assert.equal(await visit(`/?pass=${commish.press(pass)}`), "/");
  assert.deepEqual([went, world.given.length, asked], [["refresh"], 1, [200]]);
});

test("a proxy that turns signed-out people away doesn’t keep them from signing up", async (t) => {
  const { commish, world, went, visit, store, pass } = await running(t);
  // What a browser says about a redirect it was told not to follow.
  const redirect = { type: "opaqueredirect", status: 0 };
  const guards = [
    () => redirect,
    () => new Response("Not found", { status: 404 }),
    () => Response.json({ status: 401 }, { status: 401 }),
    () => new Response("<h1>Sign in</h1>", { headers: { "content-type": "text/html" } }),
  ];
  for (const guard of guards) {
    went.length = 0;
    world.guard = guard;
    await visit(`/?pass=${commish.press(pass)}`);
    assert.deepEqual([went, store.size], [["/sign-up"], 1]);
  }
  // Too many requests say nothing about who is there.
  went.length = 0;
  world.guard = () => new Response(null, { status: 429 });
  await visit(`/?pass=${commish.press(pass)}`);
  assert.deepEqual([went, store.size], [[], 1]);
  // Signed in now. This app’s addresses end with a slash.
  world.guard = (path) => (path.endsWith("/") ? null : redirect);
  world.customer = "user_42";
  await visit("/welcome/");
  assert.deepEqual([went.at(-1), world.given.length, store.size], ["refresh", 1, 0]);
});

test("a gift that couldn’t be saved is tried again on the next page", async (t) => {
  t.mock.method(console, "error", () => {});
  const { commish, world, visit, store, asked, pass } = await running(t);
  Object.assign(world, { customer: "user_42", broken: true });
  await visit(`/?pass=${commish.press(pass)}`);
  assert.deepEqual([asked, store.size], [[503], 1]);
  world.broken = false;
  await visit("/notes");
  assert.deepEqual([asked, store.size, world.given.length], [[503, 200], 0, 1]);
});

test("a pass is for one customer, and nothing else in an address is taken for one", async (t) => {
  const { commish, world, went, visit, store, asked, pass } = await running(t);
  world.customer = "user_42";
  await visit(`/?pass=${commish.press(pass)}`);
  world.customer = "user_99";
  await visit(`/?pass=${commish.press(pass)}`);
  assert.deepEqual([world.given.length, went, store.size], [1, ["refresh"], 0]);
  // Your own “pass” stays where it is.
  assert.equal(await visit("/tickets?pass=weekend"), "/tickets?pass=weekend");
  assert.equal(asked.length, 2);
  // Ten minutes later it's over, and nobody is asked about it.
  store.set("commish-pass", `${"t".repeat(43)} ${Date.now() - 11 * 60_000}`);
  await visit("/notes");
  assert.deepEqual([asked.length, store.size], [2, 0]);
});

test("another site can’t use a pass for whoever is signed in", async (t) => {
  const { commish, world, route, pass } = await running(t);
  world.customer = "user_42";
  const send = (from) =>
    route.POST(
      new Request("https://driftnote.app/api/pass", {
        method: "POST",
        body: commish.press(pass),
        headers: from ? { "sec-fetch-site": from } : {},
      }),
    );
  for (const from of ["cross-site", "same-site", "none"])
    assert.equal((await send(from)).status, 403);
  assert.equal(world.given.length, 0);
  assert.equal((await send(null)).status, 200);
});
