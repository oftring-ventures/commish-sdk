import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { chmodSync, lstatSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { addHelp, runAddCommand } from "../packages/sdk/bin/add-command.mjs";
import { liveHelp } from "../packages/sdk/bin/live-command.mjs";
import { fakeInstaller, referralsApp } from "./fixtures/referrals-app.mjs";
import { startReferralsServer } from "./fixtures/referrals-server.mjs";

const executable = fileURLToPath(new URL("../packages/sdk/bin/init.mjs", import.meta.url));
const ansi = "\u001b";
// Everything is added, and the app still has to be started.
const added = 2;
const key = /cm_test_rk_[A-Za-z0-9_-]{43}/;
async function serve(t, options) {
  const server = await startReferralsServer(options);
  t.after(server.close);
  return server;
}
/** Runs the command in this process and collects everything it said. */
async function add(app, server, args = [], tools = {}) {
  const said = { out: [], events: [] };
  const code = await runAddCommand(
    // One look at an app that isn’t there: what happens after is tested on its own.
    // The time to wait covers the approval, so a test that approves by hand gives some.
    [
      "referrals",
      ...(server
        ? [
            "--api-url",
            server.url,
            "--app-url",
            "http://localhost:1",
            ...(args.includes("--wait") ? [] : ["--wait", "0"]),
          ]
        : []),
      ...args,
    ],
    {
      root: app.root,
      signals: new EventEmitter(),
      tools: { onPath: () => false, runTool: async () => ({ code: 1, output: "" }) },
      launch: fakeInstaller(app).launch,
      out: (text) => said.out.push(text),
      diagnostic: (text) => said.events.push(JSON.parse(text)),
      ...tools,
    },
  );
  const text = said.out.join("\n");
  assert.doesNotMatch(text + JSON.stringify(said.events), key, "a key was printed");
  return { code, text, ...said, receipt: args.includes("--json") ? JSON.parse(text) : null };
}
const listing = (app) =>
  readdirSync(app.root, { recursive: true }).filter((path) => !path.startsWith("node_modules"));

test("--plan shows everything and touches nothing", async (t) => {
  const app = referralsApp(t);
  const before = listing(app);
  const { code, text } = await add(app, null, ["--plan"]);
  assert.equal(code, 0);
  assert.match(text, /Found Next\.js, Better Auth and Stripe\./);
  assert.match(text, /This will add:\n {2}- Test keys +\.env\.local\n/);
  assert.match(text, /\+ {7}<Referrals \/>/);
  assert.match(text, /- {3}const session = await stripe\.checkout\.sessions\.create\(\{/);
  assert.match(
    text,
    /\nIt installs @commish\/sdk too, in package\.json and your lockfile\.\n\nNew files, yours to change:\n/,
  );
  assert.match(text, /Nothing has changed\. Run it again without --plan/);
  assert(!text.includes(ansi));
  for (const line of text.split("\n")) assert(line.length <= 100, line);
  assert.deepEqual(listing(app), before);
  const { receipt } = await add(app, null, ["--plan", "--json"]);
  assert.equal(receipt.mutations, false);
  assert.deepEqual(receipt.changes.map(({ path }) => path).sort(), [
    "app/api/stripe/route.ts",
    "app/pricing/actions.ts",
    "app/settings/page.tsx",
    "lib/auth.ts",
  ]);
  assert.equal(receipt.edits, undefined);
});

test("the reward is said in the words the widget uses", async (t) => {
  const said = async ([kind, friendAmount, customerAmount, unitName = null]) => {
    const reward = { kind, friendAmount, customerAmount, unitName };
    const { text } = await add(referralsApp(t), await serve(t, { reward }));
    const [, friend, customer] = /Each friend gets (.+), and the customer gets (.+)\.\n/.exec(text);
    return `${friend} / ${customer}`;
  };
  const rewards = [
    ["months", 1, 3],
    ["dollars", 1500, 12.5],
    ["credits", 1, 10000],
    ["gigabytes", 1, 5],
    ["seats", 1, 2],
    ["other", 1, 3, "Exports"],
    ["other", 1, 2, "extra project"],
    ["other", 1, 2, "API calls"],
  ];
  assert.deepEqual(await Promise.all(rewards.map(said)), [
    "a month free / 3 months free",
    "$1,500 off / $12.50 off",
    "1 credit / 10,000 credits",
    "1 GB / 5 GB",
    "1 seat / 2 seats",
    "1 export / 3 exports",
    "1 extra project / 2 extra projects",
    "1 API call / 2 API calls",
  ]);
});

test("help says what each option does", () => {
  for (const { flags, meanings } of [addHelp(), liveHelp()])
    assert.deepEqual(
      flags.map((flag) => flag.split(" ")[0]),
      Object.keys(meanings),
    );
});

test("an approved run adds all five, and a second run changes nothing", async (t) => {
  const app = referralsApp(t);
  const server = await serve(t);
  const installer = fakeInstaller(app);
  const first = await add(app, server, ["--json"], { launch: installer.launch });
  assert.equal(first.code, added, first.text);
  assert.equal(first.receipt.status, "waiting");
  assert.deepEqual(
    first.events
      .map((event) => event.status)
      .filter((status) => !["change", "checking", "step"].includes(status)),
    [
      "plan",
      "authorization_required",
      "approved",
      "reward",
      "step_added",
      "installing",
      ...Array(4).fill("step_added"),
    ],
  );
  assert.match(first.events[1].approvalUrl, /\/cli\/referrals\/rsr_[a-f0-9]{32}$/);
  assert.match(installer.runs[0].join(" "), /^pnpm add --save-exact @commish\/sdk@\d/);
  const env = app.read(".env.local");
  assert.match(
    env,
    /^COMMISH_REFERRALS_KEY=cm_test_rk_[\w-]{43}\nCOMMISH_API_URL=http:\/\/127\.0\.0\.1:\d+\/api\/v1\n$/,
  );
  assert.equal(lstatSync(join(app.root, ".env.local")).mode & 0o777, 0o600);
  assert.equal(
    lstatSync(join(app.root, ".commish/referrals/.env.setup.local")).mode & 0o777,
    0o600,
  );
  // A listing of its names shows no key.
  const setup = app.read(".commish/referrals/.env.setup.local");
  assert.match(setup, /cm_test_rk_/);
  assert.equal(setup.replace(/=.*/g, ""), "COMMISH_SETUP\n");
  assert.deepEqual(first.events[3].reward, server.state.reward);
  assert.equal(lstatSync(join(app.root, "components/referrals")).mode & 0o777, 0o755);
  assert.match(app.read("lib/auth.ts"), /friendJoined\(user\)/);
  assert.match(app.read("app/i/[code]/page.tsx"), /InvitationPage/);

  // The files are the developer's now: what they change stays.
  app.write(
    "components/referrals/words.ts",
    `${app.read("components/referrals/words.ts")}// mine\n`,
  );
  const kept = listing(app).filter((path) => lstatSync(join(app.root, path)).isFile());
  const bodies = kept.map((path) => app.read(path));
  const second = await add(app, server, ["--json"], { launch: installer.launch });
  assert.equal(second.code, added);
  assert.equal(second.receipt.status, "waiting");
  assert.equal(installer.runs.length, 1);
  assert.equal(server.state.setups.size, 1);
  assert.deepEqual(
    kept.map((path) => app.read(path)),
    bodies,
  );
  assert(!second.events.some((event) => event.status === "authorization_required"));
});

test("before approval only the private folder is written, and a stopped run goes on", async (t) => {
  const app = referralsApp(t);
  const server = await serve(t, { approve: "by_hand" });
  const before = listing(app);
  const signals = new EventEmitter();
  const waiting = add(app, server, ["--json", "--wait", "30"], { signals });
  while (!server.state.requests.some(({ method }) => method === "GET"))
    await new Promise((resolve) => setTimeout(resolve, 50));
  signals.emit("SIGINT");
  const stopped = await waiting;
  assert.equal(stopped.code, 130);
  assert.equal(stopped.receipt.code, "interrupted");
  assert.deepEqual(
    listing(app).filter((path) => !path.startsWith(".commish")),
    before,
  );
  const link = stopped.events.find(({ status }) => status === "authorization_required");

  server.approveSetup(link.approvalUrl.split("/").at(-1));
  const again = await add(app, server, ["--json"]);
  assert.equal(again.code, added);
  assert.equal(server.state.setups.size, 1);
});

test("a refused request starts over; an old one gets a new link", async (t) => {
  const app = referralsApp(t);
  const server = await serve(t, { approve: "by_hand" });
  const run = (then) => {
    const signals = new EventEmitter();
    const events = [];
    return add(app, server, ["--json", "--wait", "4"], {
      signals,
      diagnostic: (text) => {
        const event = JSON.parse(text);
        events.push(event);
        if (event.status === "authorization_required")
          then(event.approvalUrl.split("/").at(-1), signals);
      },
    });
  };
  const denied = await run((id) => server.approveSetup(id, "denied"));
  assert.deepEqual([denied.code, denied.receipt.code], [1, "setup_denied"]);
  await run((id, signals) => {
    server.approveSetup(id, "expired");
    signals.emit("SIGINT");
  });
  const done = await run((id) => server.approveSetup(id));
  assert.equal(done.code, added);
  assert.equal(server.state.setups.size, 3);
});

test("a server that fails part of the way is asked again", async (t) => {
  const app = referralsApp(t);
  const server = await serve(t, { approve: "by_hand" });
  server.fail(/\/api\/cli\/referrals$/, 503);
  const down = await add(app, server, ["--json"]);
  assert.deepEqual([down.code, down.receipt.code], [2, "service_unavailable"]);
  const done = await add(app, server, ["--json", "--wait", "10"], {
    diagnostic: (text) => {
      const event = JSON.parse(text);
      if (event.status !== "authorization_required") return;
      server.fail(/\/api\/cli\/referrals$/, "drop");
      server.approveSetup(event.approvalUrl.split("/").at(-1));
    },
  });
  assert.equal(done.code, added);
});

test("what a server says can’t steer the terminal, and it can’t set the pace past its link", async (t) => {
  const app = referralsApp(t);
  const setup = {
    requestId: `rsr_${"a".repeat(32)}`,
    pairingCode: "ABCD-1234",
    expiresAt: new Date(Date.now() + 1500).toISOString(),
    mode: "test",
    projectName: `Drift\u001b]0;gone\u0007\u001b[2J\u202enote\r\n`,
    status: "approved",
  };
  const server = { url: "http://127.0.0.1:9" };
  const { text, events } = await add(app, server, ["--json"], {
    fetcher: async () => Response.json({ data: setup }),
  });
  assert.equal(events.find(({ status }) => status === "approved").projectName, "Driftnote", text);

  const late = await add(referralsApp(t), server, ["--json", "--wait", "30"], {
    fetcher: async (_url, { method }) =>
      method === "POST"
        ? Response.json({ data: { ...setup, status: "pending" } })
        : Response.json(
            { error: { code: "rate_limited" } },
            { status: 429, headers: { "retry-after": "9000" } },
          ),
  });
  assert.deepEqual([late.code, late.receipt.code], [2, "setup_expired"]);
});

test("a package that can’t be added stops before the code changes", async (t) => {
  const app = referralsApp(t);
  const server = await serve(t);
  const failed = await add(app, server, ["--json"], {
    launch: fakeInstaller(app, { code: 1 }).launch,
  });
  assert.deepEqual([failed.code, failed.receipt.code], [1, "install_failed"]);
  assert.match(failed.receipt.guidance, /pnpm add --save-exact/);
  assert.doesNotMatch(app.read("lib/auth.ts"), /friendJoined/);
  assert.equal((await add(app, server)).code, added);
});

test("code it doesn’t know is left alone, with what to do", async (t) => {
  const options = "export const auth = betterAuth(options);\n";
  const app = referralsApp(t, {
    files: { "lib/auth.ts": `import { betterAuth } from "better-auth";\n${options}` },
  });
  const server = await serve(t);
  const { code, text } = await add(app, server);
  assert.equal(code, 2);
  assert.match(text, /! One change is yours to make\n {4}In lib\/auth\.ts, right after/);
  assert.match(text, /await friendJoined\(\{ id: user\.id/);
  assert(app.read("lib/auth.ts").endsWith(options));
  app.write("lib/auth.ts", `${app.read("lib/auth.ts")}await friendJoined(user);\n`);
  const { receipt } = await add(app, server, ["--json"]);
  assert.equal(receipt.steps.signups.status, "waiting");
});

test("keys that are already there are respected", async (t) => {
  const server = await serve(t);
  const run = async (env) => {
    const app = referralsApp(t, { files: { ".env.local": env } });
    chmodSync(join(app.root, ".env.local"), 0o640);
    return { app, ...(await add(app, server, ["--json"])) };
  };
  const live = await run(`COMMISH_REFERRALS_KEY=cm_live_rk_${"a".repeat(43)}\n`);
  assert.deepEqual([live.code, live.receipt.code], [1, "live_key_found"]);
  assert.match(live.receipt.guidance, /in \.env\.local is a Live key/);
  for (const file of [
    ".env",
    ".env.development.local",
    ".env.production",
    ".env.production.local",
  ]) {
    const app = referralsApp(t, {
      files: { [file]: `COMMISH_REFERRALS_KEY=cm_live_rk_${"a".repeat(43)}\n` },
    });
    const { receipt } = await add(app, server, ["--json"]);
    assert.deepEqual([receipt.code, receipt.file], ["live_key_found", file]);
  }
  assert.equal(server.state.setups.size, 0);
  assert.equal((await run("COMMISH_REFERRALS_KEY=nonsense\n")).receipt.code, "invalid_saved_key");
  assert.equal(
    (await run("COMMISH_API_URL=https://example.com/api/v1\n")).receipt.code,
    "env_value_conflict",
  );
  const mine = `cm_test_rk_${"m".repeat(43)}`;
  const kept = await run(`A=1\nCOMMISH_REFERRALS_KEY="${mine}"`);
  assert.equal(kept.code, added);
  assert(server.state.keys.has(mine));
  assert.match(
    kept.app.read(".env.local"),
    /^A=1\nCOMMISH_REFERRALS_KEY="cm_test_rk_m+"\nCOMMISH_API_URL=.*\n$/,
  );
  assert.equal(lstatSync(join(kept.app.root, ".env.local")).mode & 0o777, 0o640);
  const empty = await run("COMMISH_REFERRALS_KEY=\nB=$1\n");
  assert.match(empty.app.read(".env.local"), /^COMMISH_REFERRALS_KEY=cm_test_rk_.*\nB=\$1\n/);
});

test("a value the app would read instead stops before anyone is asked", async (t) => {
  const server = await serve(t);
  const run = async (files, target = server) => {
    const { code, receipt } = await add(referralsApp(t, { files }), target, ["--json"]);
    return [code, receipt.code, receipt.file, receipt.name];
  };
  const [mine, other] = ["m", "o"].map((letter) => `cm_test_rk_${letter.repeat(43)}`);
  const [name, address] = ["COMMISH_REFERRALS_KEY", "COMMISH_API_URL"];
  const first = ".env.development.local";
  const shadowed = [1, "env_value_shadowed", first];
  assert.deepEqual(await run({ [first]: `${name}=${other}\n` }), [...shadowed, name]);
  assert.deepEqual(
    await run({ [first]: `${name}=${other}\n`, ".env.local": `${name}=${mine}\n` }),
    [...shadowed, name],
  );
  const elsewhere = `${address}=https://example.com/api/v1\n`;
  assert.deepEqual(await run({ [first]: elsewhere }), [...shadowed, address]);

  // Without --api-url nothing is written for the address, so any other one would win.
  const conflict = [1, "env_value_conflict"];
  for (const file of [".env.local", ".env.development", ".env"])
    assert.deepEqual(await run({ [file]: elsewhere }, null), [...conflict, file, address]);
  for (const [variable, value] of [
    [name, other],
    [address, "https://example.com/api/v1"],
  ]) {
    process.env[variable] = value;
    try {
      assert.deepEqual(await run({}), [1, "env_value_shadowed", "your shell", variable]);
    } finally {
      delete process.env[variable];
    }
  }
  assert.equal(server.state.setups.size, 0);

  // The same value twice is fine, and so is an address that .env.local overrules.
  const same = { [first]: `${name}=${mine}\n`, ".env.local": `${name}=${mine}\n` };
  assert.equal((await run({ ...same, ".env": elsewhere }))[0], added);
});

test("a package that was named is installed, also over one that is there", async (t) => {
  const app = referralsApp(t, { files: { "own.tgz": "" } });
  const server = await serve(t);
  const { launch, runs } = fakeInstaller(app);
  assert.equal((await add(app, server, [], { launch })).code, added);
  const named = ["--package", join(app.root, "own.tgz")];
  assert.equal((await add(app, server, named, { launch })).code, added);
  assert.deepEqual(
    runs.map((run) => run.at(-1)),
    [runs[0].at(-1), named[1]],
  );
  const { receipt } = await add(app, null, ["--plan", "--json", ...named]);
  assert.equal(receipt.installs, "@commish/sdk");
});

test("a saved key that nobody approved in time is replaced", async (t) => {
  const mine = `cm_test_rk_${"m".repeat(43)}`;
  const app = referralsApp(t, { files: { ".env.local": `COMMISH_REFERRALS_KEY=${mine}\n` } });
  const server = await serve(t, { approve: "by_hand" });
  const link = ({ events }) => events.find((event) => event.approvalUrl).approvalUrl;
  const late = await add(app, server, ["--json"]);
  server.approveSetup(link(late).split("/").at(-1), "expired");
  const again = await add(app, server, ["--json"]);
  assert.notEqual(link(again), link(late));
  assert.match(app.read(".env.local"), /=cm_test_rk_m+\n/);
  server.approveSetup(link(again).split("/").at(-1));
  assert.equal((await add(app, server)).code, added);
  assert.doesNotMatch(app.read(".env.local"), /cm_test_rk_m+\n/);
});

test("a project whose Test key was revoked connects again with a new one", async (t) => {
  const app = referralsApp(t);
  const server = await serve(t);
  await add(app, server, ["--name", "Pixelcraft"]);
  const saved = () => key.exec(app.read(".env.local"))[0];
  const first = saved();
  app.write(".env.local", app.read(".env.local").replace(first, `"${first}" # Commish`));
  const code = app.read("lib/auth.ts");
  server.revokeTestKeys();
  server.state.approve = "by_hand";

  // The old key stays until the new one works, and a stopped run keeps its link.
  const stopped = await add(app, server, ["--json"]);
  assert.deepEqual([stopped.code, stopped.receipt.code], [2, "approval_pending"]);
  const link = ({ events }) => events.find((event) => event.approvalUrl).approvalUrl;
  assert(stopped.events.some(({ status }) => status === "key_revoked"));
  assert.equal(saved(), first);
  const again = await add(app, server, ["--json"]);
  assert.equal(link(again), link(stopped));
  assert(!again.events.some(({ status }) => status === "key_revoked"));

  server.approveSetup(link(again).split("/").at(-1));
  const done = await add(app, server);
  assert.equal(done.code, added, done.text);
  assert.notEqual(saved(), first);
  assert(server.state.keys.has(saved()));
  assert.match(app.read(".env.local"), /^COMMISH_REFERRALS_KEY="cm_test_rk_[\w-]{43}" # Commish\n/);
  assert.equal(app.read("lib/auth.ts"), code);
  assert.equal((await add(app, server)).code, added);
  // It is still the same project, also without --name.
  assert.deepEqual(
    [...server.state.setups.values()].map(({ projectName }) => projectName),
    ["Pixelcraft", "Pixelcraft"],
  );

  // And once more, with a link that nobody used in time.
  server.revokeTestKeys();
  const late = await add(app, server, ["--json"]);
  server.approveSetup(link(late).split("/").at(-1), "expired");
  assert.notEqual(link(await add(app, server, ["--json"])), link(late));
  const { text } = await add(app, server);
  assert.match(text, /Open this page:/);
});

test("links and readable state are refused", async (t) => {
  const server = await serve(t);
  const linked = referralsApp(t);
  const elsewhere = referralsApp(t);
  symlinkSync(join(elsewhere.root, "secrets"), join(linked.root, ".env.local"));
  const first = await add(linked, server, ["--json"]);
  assert.equal(first.receipt.code, "linked_path");
  assert.match(first.receipt.guidance, /^\.env\.local is a link to another place/);
  const folder = referralsApp(t);
  symlinkSync(elsewhere.root, join(folder.root, ".commish"));
  assert.equal((await add(folder, server, ["--json"])).receipt.path, ".commish");
  const shared = referralsApp(t);
  symlinkSync(elsewhere.root, join(shared.root, "components"));
  const before = listing(shared);
  assert.equal((await add(shared, server, ["--json"])).receipt.path, "components");
  assert.deepEqual(listing(shared), before);
  assert.equal(server.state.setups.size, 0);
  const open = referralsApp(t);
  await add(open, server);
  chmodSync(join(open.root, ".commish/referrals/.env.setup.local"), 0o644);
  assert.equal((await add(open, server, ["--json"])).receipt.code, "unsafe_file_permissions");
  assert.deepEqual(
    readdirSync(elsewhere.root).filter((name) => /secrets|gitignore|referrals/.test(name)),
    [],
  );
});

test("on a terminal, Enter opens the page and the colours stay optional", async (t) => {
  const app = referralsApp(t);
  const server = await serve(t, { approve: "by_hand" });
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, pause() {} });
  const opened = [];
  const run = add(app, server, ["--wait", "4"], {
    stdin,
    stdout: { isTTY: true, columns: 80 },
    env: { TERM: "xterm" },
    openBrowser: async (url) => {
      opened.push(url);
      await fetch(url);
      return true;
    },
  });
  while (!stdin.listenerCount("data")) await new Promise((resolve) => setTimeout(resolve, 20));
  stdin.emit("data", "\n");
  const { code, text } = await run;
  assert.equal(code, added);
  assert.equal(opened.length, 1);
  assert.equal(stdin.listenerCount("data"), 0);
  assert.match(text, /Press Enter to open this page/);
  const plain = stripVTControlCharacters(text);
  assert.notEqual(plain, text);
  assert.match(plain, /──◆|◆ ──/);
  // An address and the project’s own code are never broken up.
  for (const line of plain.split("\n"))
    if (!/\/cli\/referrals\/|^ +\d+ [+-] /.test(line)) assert(line.length <= 80, line);
  for (const flag of ["--non-interactive", "--no-open", "--json"]) {
    const listening = Object.assign(new EventEmitter(), { isTTY: true });
    listening.on("newListener", () => assert.fail(`${flag} still listens`));
    const stdout = { isTTY: true, columns: 80 };
    await add(referralsApp(t), await serve(t), [flag], { stdin: listening, stdout });
  }
  const quiet = await add(app, null, ["--plan"], {
    stdout: { isTTY: true, columns: 80 },
    env: { TERM: "xterm", NO_COLOR: "1" },
  });
  assert(!quiet.text.includes(ansi));
});

test("the installed command waits, and stops cleanly", async (t) => {
  const app = referralsApp(t);
  const server = await serve(t, { approve: "by_hand" });
  const child = spawn(
    process.execPath,
    [executable, "add", "referrals", "--api-url", server.apiUrl, "--json"],
    { cwd: app.root, stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  let progress = "";
  child.stderr.on("data", (chunk) => {
    progress += chunk;
    if (progress.includes("authorization_required")) child.kill("SIGINT");
  });
  const [code] = await once(child, "close");
  assert.equal(code, 130, out + progress);
  assert.equal(JSON.parse(out).code, "interrupted");
  const wrong = (args) =>
    spawnSync(process.execPath, [executable, "add", ...args], { cwd: app.root });
  for (const args of [[], ["other"], ["referrals", "extra"], ["referrals", "--nope"]])
    assert.equal(wrong(args).status, 1, args.join(" "));
  for (const args of [
    ["--api-url", "http://example.com"],
    ["--package", "nowhere.tgz"],
    ["--name", " "],
  ])
    assert.equal(wrong(["referrals", "--plan", ...args]).status, 1, args.join(" "));
  rmSync(join(app.root, "app"), { recursive: true });
  const text = wrong(["referrals"]);
  assert.equal(text.status, 1);
  assert.match(text.stdout.toString(), /This project has no app folder/);
});
