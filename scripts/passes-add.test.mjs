import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readdirSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { runAddCommand } from "../packages/sdk/bin/add-command.mjs";
import { addPassesHelp } from "../packages/sdk/bin/add-passes.mjs";
import { startPassesServer } from "./fixtures/passes-server.mjs";
import { fakeInstaller, referralsApp } from "./fixtures/referrals-app.mjs";

const key = /cm_pass_[A-Za-z0-9_-]{43}/;
const lib = "lib/passes.ts";
const written = [lib, "app/api/pass/route.ts", "components/pass-arrival.tsx"];
/** A project, its Commish, and the command, which says what it printed. */
async function start(t, { files, dependencies, ...options } = {}) {
  const app = referralsApp(t, { files, dependencies });
  const server = await startPassesServer(options);
  t.after(server.close);
  const installer = fakeInstaller(app, { part: "passes" });
  async function add(args = [], { heard = () => {}, ...tools } = {}) {
    const said = { out: [], events: [] };
    const code = await runAddCommand(
      [
        "passes",
        "--api-url",
        server.origin,
        ...(args.includes("--wait") ? [] : ["--wait", "0"]),
        ...args,
      ],
      {
        root: app.root,
        env: {},
        signals: new EventEmitter(),
        launch: installer.launch,
        out: (text) => {
          said.out.push(text);
          heard(text);
        },
        diagnostic: (text) => said.events.push(JSON.parse(text)),
        ...tools,
      },
    );
    const text = said.out.join("\n");
    assert.doesNotMatch(text + JSON.stringify(said.events), key, "a key was printed");
    return { code, text, ...said, receipt: args.includes("--json") ? JSON.parse(text) : null };
  }
  return { app, server, add, installs: installer.runs };
}
const listing = (app) =>
  readdirSync(app.root, { recursive: true })
    .filter((path) => !path.startsWith("node_modules"))
    .sort();
const savedKey = (app) => /^COMMISH_PASSES_KEY=(.+)$/m.exec(app.read(".env.local"))?.[1];

test("--plan shows everything and touches nothing", async (t) => {
  const { app, server, add } = await start(t);
  const before = listing(app);
  const { code, text } = await add(["--plan"]);
  assert.equal(code, 0);
  assert.match(text, /Found Next\.js and Better Auth\. This will add:\n {2}- Your app’s key/);
  assert.match(text, /It installs @commish\/sdk too, in package\.json and your lockfile\./);
  for (const path of written) assert.equal(text.includes(`\n  ${path}\n`), true, path);
  assert.match(text, /\+ {7}<body>\{children\}<PassArrival \/><\/body>/);
  assert.match(text, /Yours to do: In lib\/passes\.ts, make givePass\(\)/);
  assert.match(text, /Nothing has changed\. Run it again without --plan/);
  for (const line of text.split("\n")) assert.equal(line.length <= 100, true, line);
  assert.deepEqual([listing(app), server.state.calls], [before, []]);
  const { receipt } = await add(["--plan", "--json"]);
  assert.equal(receipt.mutations, false);
  assert.deepEqual(receipt.newFiles, written);
  assert.deepEqual(
    receipt.changes.map(({ path }) => path),
    ["app/layout.tsx"],
  );
  assert.equal(receipt.edits, undefined);
});

test("once someone allowed it, everything is there, and a second run changes nothing", async (t) => {
  const { app, server, add, installs } = await start(t);
  const first = await add();
  assert.equal(first.code, 0, first.text);
  assert.match(first.text, /Connected to Driftnote\./);
  assert.match(first.text, /✓ Where people arrive with a pass +app\/layout\.tsx/);
  assert.match(first.text, /✓ Who is signed in +lib\/passes\.ts/);
  assert.match(first.text, /! One change is yours to make/);
  assert.match(
    first.text,
    /Before you send the first pass:\n {2}1\. Make the change above\.\n {2}2\. Set COMMISH_PASSES_KEY on your host/,
  );
  assert.match(first.text, /The button on your passes opens driftnote\.app\./);
  assert.match(app.read("app/layout.tsx"), /<body>\{children\}<PassArrival \/><\/body>/);
  assert.match(app.read("app/layout.tsx"), /from "\.\.\/components\/pass-arrival";/);
  const secret = savedKey(app);
  assert.match(secret, key);
  assert.equal(server.state.apps.get(secret).status, "connected");
  assert.match(app.read(".env.local"), /COMMISH_API_URL=http:\/\/127\.0\.0\.1:\d+\/api\/v1\n/);
  assert.equal(statSync(join(app.root, ".env.local")).mode & 0o777, 0o600);
  assert.equal(installs.length, 1);
  assert.deepEqual(installs[0].slice(0, 3), ["pnpm", "add", "--save-exact"]);

  // They write their part, and run it once more.
  app.write(
    lib,
    app
      .read(lib)
      .replace(/ {2}\/\/ commish:fill-in[^\n]*\n[^\n]*\n/, "  await db.give(pass, customerId);\n"),
  );
  const before = listing(app).map((path) => [path, statSync(join(app.root, path)).mtimeMs]);
  const again = await add(["--json"]);
  assert.deepEqual([again.code, again.receipt.status, again.receipt.byHand], [0, "added", []]);
  assert.deepEqual(
    listing(app).map((path) => [path, statSync(join(app.root, path)).mtimeMs]),
    before,
  );
  assert.deepEqual([savedKey(app), installs.length, server.state.apps.size], [secret, 1, 1]);
});

test("nothing in the project changes before someone allows it", async (t) => {
  const { app, server, add, installs } = await start(t, { approve: "by_hand" });
  const before = listing(app);
  const first = await add(["--json"]);
  assert.deepEqual([first.code, first.receipt.code], [2, "approval_pending"]);
  const { approvalUrl, pairingCode } = first.events.at(-1);
  assert.match(approvalUrl, new RegExp(`^${server.origin}/passes/[a-z0-9]{12}$`));
  assert.equal(pairingCode, approvalUrl.slice(-12, -4).replace(/^..../, "$&-").toUpperCase());
  assert.deepEqual(
    listing(app).filter((path) => !path.startsWith(".commish")),
    before,
  );
  assert.equal(installs.length, 0);
  // The same page again, and then it goes on.
  assert.equal((await add(["--json"])).events.at(-1).approvalUrl, approvalUrl);
  server.answerApps();
  assert.equal((await add(["--json"])).receipt.status, "added");
  assert.equal(server.state.apps.size, 1);
});

test("a refused or revoked key makes way for a new one", async (t) => {
  const { app, server, add } = await start(t, { approve: "by_hand" });
  await add();
  server.answerApps("denied");
  // The run after it asks anew, with another key.
  const { events } = await add(["--json"]);
  assert.equal(events.at(-1).status, "authorization_required");
  assert.equal(server.state.apps.size, 2);
  server.answerApps();
  assert.equal((await add()).code, 0);
  const old = savedKey(app);

  // Revoked in Settings, asked again, and refused: the saved key can't ask any more.
  server.state.apps.get(old).status = "revoked";
  assert.equal((await add()).code, 2);
  assert.equal(server.state.apps.get(old).status, "waiting");
  server.answerApps("denied");
  assert.equal((await add()).code, 2);
  assert.equal(savedKey(app), old);
  assert.equal((await add()).code, 2);
  assert.equal(server.state.apps.size, 3);
  server.answerApps();
  assert.equal((await add()).code, 0);
  assert.notEqual(savedKey(app), old);
  assert.equal(server.state.apps.get(savedKey(app)).status, "connected");
});

test("a replaced key that also stands in another file is named at once", async (t) => {
  const { app, server, add } = await start(t);
  await add();
  const old = savedKey(app);
  app.write(".env.production.local", `COMMISH_PASSES_KEY=${old}\n`);
  assert.equal((await add()).code, 0);
  server.state.apps.get(old).status = "denied";
  const { code, text } = await add();
  assert.equal(code, 1);
  assert.match(text.replaceAll("\n", " "), /\.env\.production\.local sets another COMMISH_PASSES/);
  assert.notEqual(savedKey(app), old);
  app.write(".env.production.local", "");
  assert.equal((await add()).code, 0);
  assert.equal(server.state.apps.size, 2);
});

test("another name asks as another app, until it is connected", async (t) => {
  const { server, add } = await start(t, { approve: "by_hand" });
  await add();
  assert.equal((await add(["--name", "Driftnote web"])).code, 2);
  assert.deepEqual(
    [...server.state.apps.values()].map(({ project }) => project),
    ["Driftnote", "Driftnote web"],
  );
  server.answerApps();
  assert.equal((await add()).code, 0);
  assert.equal((await add(["--name", "Something else"])).code, 0);
  assert.equal(server.state.apps.size, 2);
});

test("what it doesn’t know is said, with where to put it", async (t) => {
  const { app, add } = await start(t, {
    dependencies: { "better-auth": null },
    files: {
      "lib/auth.ts": null,
      "app/api/auth/[...all]/route.ts": null,
      "app/layout.tsx":
        'import { Shell } from "./shell";\n\nexport default function Layout({ children }) {\n  return <Shell>{children}</Shell>;\n}\n',
      "app/shell.tsx": "export const Shell = ({ children }) => children;\n",
    },
  });
  const { code, text, receipt } = await add(["--json"]);
  assert.equal(code, 0, text);
  assert.deepEqual(
    receipt.byHand.map(({ step }) => step),
    ["arrival", "customer", "gift"],
  );
  assert.match(receipt.byHand[0].snippet, /from "\.\.\/components\/pass-arrival";/);
  // Put anywhere in the app, it counts.
  app.write(
    "app/shell.tsx",
    'import { PassArrival } from "../components/pass-arrival";\nexport const Shell = ({ children }) => <body>{children}<PassArrival /></body>;\n',
  );
  assert.deepEqual(
    (await add(["--json"])).receipt.byHand.map(({ step }) => step),
    ["customer", "gift"],
  );
});

test("an app in any language gets its key, and nothing else is touched", async (t) => {
  const { app, server, add, installs } = await start(t, { dependencies: { next: null } });
  const refused = await add();
  assert.equal(refused.code, 1);
  assert.match(refused.text, /--key-only” to get its key/);
  const before = listing(app);
  const plan = await add(["--key-only", "--plan"]);
  assert.match(plan.text, /Commish passes\n\nThis will add:\n {2}- Your app’s key +\.env\.local\n/);
  assert.match(plan.text, /Yours to do: Someone arrives on your website with \?pass=/);
  assert.deepEqual(listing(app), before);
  const { code, text } = await add(["--key-only", "--name", "Driftnote API"]);
  assert.equal(code, 0, text);
  assert.match(text, /passes\.redeem\(params\.pass, user\.id\)/);
  assert.deepEqual(
    listing(app).filter((path) => !path.startsWith(".commish")),
    [...before, ".env.local"].sort(),
  );
  assert.equal(installs.length, 0);
  const connected = server.state.apps.get(savedKey(app));
  assert.deepEqual([connected.status, connected.project], ["connected", "Driftnote API"]);
});

test("it stops where something is in the way, and says what to do", async (t) => {
  const stopped = async (files, args = []) => {
    const { app, server, add } = await start(t, { files });
    const before = listing(app);
    const { code, text } = await add(args);
    assert.equal(code, 1, text);
    assert.deepEqual(listing(app), before);
    assert.equal(server.state.apps.size, 0);
    return text.replaceAll("\n", " ");
  };
  assert.match(
    await stopped({ [lib]: "export const passes = [];\n" }),
    /files are in the way: lib\/passes\.ts\. Move or rename them/,
  );
  assert.match(
    await stopped({ ".env.local": "COMMISH_PASSES_KEY=abc\n" }),
    /isn’t a key from this/,
  );
  assert.match(
    await stopped({ "next.config.js": 'module.exports = { basePath: "/app" };\n' }),
    /sets a basePath, and the button on a pass/,
  );
  assert.match(await stopped({ "app/layout.tsx": null }), /needs one root layout/);
  assert.match(
    await stopped({ "pages/api/pass.ts": "export default function handler() {}\n" }),
    /files are in the way: pages\/api\/pass\.ts\./,
  );
  // “next start” reads this one before .env.local.
  assert.match(
    await stopped({ ".env.production.local": `COMMISH_PASSES_KEY=cm_pass_${"a".repeat(43)}\n` }),
    /\.env\.production\.local sets another COMMISH_PASSES_KEY/,
  );
  // The app would take a good key to the wrong place once it's built.
  assert.match(
    await stopped({ ".env.production.local": "COMMISH_API_URL=https://example.com/api/v1\n" }),
    /\.env\.production\.local sets another COMMISH_API_URL/,
  );
  assert.match(
    await stopped({ ".env": `COMMISH_PASSES_KEY=cm_live_${"a".repeat(43)}\n` }),
    /\.env has a Live key where/,
  );
  assert.match(await stopped({}, ["--wait", "soon"]), /commish add passes --help/);
});

test("your own short links under /i are no business of a pass", async (t) => {
  const { add } = await start(t, {
    files: { "app/i/[slug]/page.tsx": "export default function Short() {\n  return null;\n}\n" },
  });
  const { code, text } = await add(["--plan"]);
  assert.equal(code, 0, text);
});

test("a link in place of a private file is refused before anyone is asked", async (t) => {
  const { app, server, add } = await start(t, { dependencies: { next: null } });
  app.write("elsewhere.txt", "");
  symlinkSync(join(app.root, "elsewhere.txt"), join(app.root, ".env.local"));
  for (const args of [["--key-only", "--plan"], ["--key-only"]]) {
    const { code, text } = await add(args);
    assert.equal(code, 1);
    assert.match(text.replaceAll("\n", " "), /\.env\.local is a link to another place/);
  }
  assert.equal(server.state.apps.size, 0);
});

test("what an earlier run left to do stays on the list until it is done", async (t) => {
  const { app, add } = await start(t, {
    dependencies: { "better-auth": null },
    files: {
      "lib/auth.ts": null,
      "app/api/auth/[...all]/route.ts": null,
      "app/(auth)/sign-up/page.tsx": null,
      // Nothing shows this, so it lets nobody in.
      "components/unused.tsx":
        'import { PassArrival } from "./pass-arrival";\nexport const Unused = () => <PassArrival />;\n',
    },
  });
  const left = async () => {
    const { receipt } = await add(["--json"]);
    return receipt.byHand.map(({ step, file }) => [step, file]);
  };
  const todo = [
    ["arrival", "components/pass-arrival.tsx"],
    ["customer", lib],
    ["gift", lib],
  ];
  const plan = await add(["--plan", "--json"]);
  assert.deepEqual(
    plan.receipt.steps.flatMap(({ step, byHand = [] }) => byHand.map(({ file }) => [step, file])),
    todo,
  );
  assert.deepEqual(await left(), todo);
  assert.match(app.read("app/layout.tsx"), /<PassArrival \/>/);
  // A sign-in this knows came later. The file from before still says nobody is signed in.
  const own = JSON.parse(app.read("package.json"));
  own.dependencies["@clerk/nextjs"] = "7.0.0";
  app.write("package.json", JSON.stringify(own));
  assert.deepEqual(await left(), todo);
  const arrival = app.read("components/pass-arrival.tsx");
  app.write(
    "components/pass-arrival.tsx",
    arrival.replace(/\/\/ commish:fill-in[^\n]*\n/, "").replace('string = "/"', 'string = "/join"'),
  );
  assert.deepEqual(await left(), todo.slice(1));
});

test("on a terminal, Enter opens the page and the steps have their colors", async (t) => {
  const { server, add } = await start(t, { approve: "by_hand" });
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, pause() {} });
  const opened = [];
  const { code, text } = await add(["--wait", "30"], {
    env: { TERM: "xterm", COLORTERM: "truecolor" },
    stdin,
    stdout: { isTTY: true, columns: 80 },
    openBrowser: (url) => {
      opened.push(url);
      server.answerApps();
    },
    heard: (line) => {
      if (line.includes("Press Enter")) setImmediate(() => stdin.emit("data", "\n"));
    },
  });
  assert.equal(code, 0, text);
  assert.deepEqual(opened, [`${server.origin}/passes/${[...server.state.apps.values()][0].id}`]);
});

test("help says what each option does, and “passes” as a name is only a name", async (t) => {
  const { flags, meanings } = addPassesHelp();
  assert.deepEqual(
    flags.map((flag) => flag.split(" ")[0]),
    Object.keys(meanings),
  );
  const { app, add } = await start(t);
  const { code, text } = await add(["--help"]);
  assert.equal(code, 0);
  assert.match(stripVTControlCharacters(text), /^commish add passes \[options\]\n/);
  const out = [];
  await runAddCommand(["--name", "passes", "referrals", "--plan", "--json"], {
    root: app.root,
    signals: new EventEmitter(),
    out: (line) => out.push(line),
    diagnostic: () => {},
  });
  assert.equal(JSON.parse(out[0]).projectName, "passes");
  assert.equal(JSON.parse(out[0]).steps.length, 5);
});
