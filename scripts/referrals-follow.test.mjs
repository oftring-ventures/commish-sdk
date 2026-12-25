import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, join } from "node:path";
import test from "node:test";
import { runAddCommand } from "../packages/sdk/bin/add-command.mjs";
import {
  createChecks,
  localOrigin,
  startCommand,
  systemTools,
} from "../packages/sdk/bin/referrals-checks.mjs";
import { isLinkCode } from "../packages/sdk/bin/referrals-follow.mjs";
import { endTrial, stripeTestKey } from "../packages/sdk/bin/referrals-trial.mjs";
import { createReferrals } from "../packages/sdk/dist/referrals.js";
import { fakeInstaller, referralsApp } from "./fixtures/referrals-app.mjs";
import { startReferralsServer } from "./fixtures/referrals-server.mjs";

const listen = async (t, handler) => {
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    handler(request, response, text);
  });
  await new Promise((resolve) => server.listen(0, "localhost", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://localhost:${server.address().port}`;
};
/** The developer's app, as far as the command can see it from outside. */
async function runningApp(t, keyOf = () => null) {
  const app = { mode: "test", status: 200, signUp: 200, agents: new Set(), keyOf };
  app.url = await listen(t, (request, response) => {
    app.agents.add(request.headers["user-agent"]);
    const signUp = request.url === "/api/auth/ok";
    response.writeHead(signUp ? app.signUp : app.status, { location: "/login" });
    const key = app.keyOf();
    const project = key && createReferrals({ key }).project;
    const marks = `data-referrals="${app.mode}"${project ? ` data-project="${project}"` : ""}`;
    response.end(app.mode && !signUp ? `<div ${marks}></div>` : "");
  });
  return app;
}
/** Stripe's subscriptions, for one test account. */
async function stripeAccount(t) {
  const account = { subscriptions: [], requests: [], refuse: false };
  account.url = await listen(t, (request, response, text) => {
    account.requests.push(`${request.method} ${request.url} ${text}`);
    account.key = request.headers.authorization;
    if (account.refuse) return response.writeHead(403).end("{}");
    const { pathname, searchParams } = new URL(request.url, "http://stripe");
    const id = /^\/v1\/subscriptions\/(\w+)$/.exec(pathname)?.[1];
    const found = account.subscriptions.find((item) => item.id === id);
    if (found) {
      found.status = "active";
      account.onEnd?.(found);
    }
    const status = searchParams.get("status");
    const all = account.subscriptions.filter((item) => item.status === status);
    const from = all.findIndex((item) => item.id === searchParams.get("starting_after")) + 1;
    const to = from + Number(searchParams.get("limit"));
    response.end(JSON.stringify(found ?? { data: all.slice(from, to), has_more: to < all.length }));
  });
  return account;
}
const trialing = (friendId, more = {}) => ({
  id: `sub_${friendId}`,
  status: "trialing",
  livemode: false,
  metadata: { commish_friend: friendId },
  ...more,
});
const signal = new AbortController().signal;
/** Sets variables of this terminal for one test. */
function exported(t, values) {
  const before = { ...process.env };
  Object.assign(process.env, values);
  t.after(() => {
    process.env = before;
  });
}
/** One run of the whole command against a server that answers these requests itself. */
async function runWith(t, answers, args = []) {
  const project = referralsApp(t);
  const asked = [];
  const out = [];
  const events = [];
  const started = Date.now();
  const code = await runAddCommand(
    [
      "referrals",
      "--json",
      "--api-url",
      "http://127.0.0.1:9",
      "--app-url",
      "http://localhost:1",
      ...args,
    ],
    {
      root: project.root,
      signals: new EventEmitter(),
      launch: fakeInstaller(project).launch,
      tools: none,
      fetcher: async (url, { method }) => {
        const path = `${method} ${new URL(url).pathname}`;
        asked.push(path);
        const answer = answers[path] ?? {};
        return answer instanceof Response ? answer.clone() : Response.json({ data: answer });
      },
      out: (text) => out.push(text),
      diagnostic: (text) => events.push(JSON.parse(text)),
    },
  );
  return { code, asked, events, receipt: JSON.parse(out.join("")), ms: Date.now() - started };
}
const setup = {
  requestId: `rsr_${"a".repeat(32)}`,
  pairingCode: "ABCD-1234",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  mode: "test",
  projectName: "Driftnote",
  status: "approved",
};
const none = { onPath: () => false, runTool: async () => ({ code: 0, output: "" }) };
/** What the installed Stripe tool says of itself: older versions have no word for all events. */
const helped = (args, help = "--forward-to") =>
  args.at(-1) === "--help" ? { code: 0, output: help } : null;
const forwarding = (address) => ({
  onPath: () => true,
  ran: [],
  async runTool(command, args) {
    const help = helped(args);
    if (help) return help;
    this.ran.push([command, ...args].join(" "));
    return { code: 0, output: `node x\n/opt/bin/stripe listen --forward-to ${address}\n` };
  },
});

test("the first referral is followed from the link to the reward", {
  timeout: 60_000,
}, async (t) => {
  const project = referralsApp(t, {
    files: {
      ".env.local": "STRIPE_SECRET_KEY=sk_test_fixture000\nSTRIPE_WEBHOOK_SECRET=whsec_1\n",
    },
  });
  const server = await startReferralsServer();
  t.after(server.close);
  const app = await runningApp(t, () => [...server.state.keys][0]);
  const stripe = await stripeAccount(t);
  const report = async (path, body) => {
    const [key] = server.state.keys;
    const response = await fetch(`${server.apiUrl}/referrals${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, path);
  };
  stripe.subscriptions = [
    trialing("someone-else"),
    trialing("f1", { livemode: true, id: "sub_live" }),
  ];
  stripe.onEnd = () =>
    report("/payments", {
      friendId: "f1",
      paymentId: "in_1",
      paidAt: new Date().toISOString(),
      amount: 1900,
      currency: "usd",
      sameCard: false,
    });
  const tools = forwarding(`${new URL(app.url).host}/api/stripe`);
  const runTool = tools.runTool.bind(tools);
  tools.runTool = async (command, args) => {
    // Stripe's event reaches the app, whose SDK tells Commish about it.
    if (args[0] === "trigger") await report("/checks", { check: "payments" });
    return runTool(command, args);
  };
  const events = [];
  const out = [];
  const code = await runAddCommand(
    [
      "referrals",
      "--json",
      "--api-url",
      server.url,
      "--app-url",
      app.url,
      "--stripe-url",
      stripe.url,
    ],
    {
      root: project.root,
      signals: new EventEmitter(),
      launch: fakeInstaller(project).launch,
      tools,
      out: (text) => out.push(text),
      diagnostic: (text) => {
        const event = JSON.parse(text);
        events.push(event);
        if (event.status === "ready")
          void report("/opens", { code: "theo" }).then(() =>
            report("/friends", { code: "theo", friendId: "f1" }),
          );
        if (event.status === "friend_joined") stripe.subscriptions.push(trialing("f1"));
        // A server that drops a line in the middle is only asked again.
        if (event.status === "friend_joined") server.fail(/progress$/, "drop", 2);
      },
    },
  );
  assert.equal(code, 0, JSON.stringify(events.at(-1)));
  const receipt = JSON.parse(out.join(""));
  assert.equal(receipt.status, "earned");
  assert.equal(receipt.customerName, "Theo");
  assert.deepEqual(
    events
      .map((event) => event.status)
      .filter((status) => /ready|link|friend|trial|refund/.test(status)),
    ["ready", "link_opened", "friend_joined", "trial_ended", "friend_paid", "refund_days_skipped"],
  );
  assert.equal(events.find((event) => event.status === "ready").link, `${app.url}/i/theo`);
  assert.deepEqual(
    stripe.requests.filter((line) => line.startsWith("POST")),
    ["POST /v1/subscriptions/sub_f1 trial_end=now"],
  );
  assert.equal(stripe.key, "Bearer sk_test_fixture000");
  assert(tools.ran.includes("stripe trigger customer.created"));
  assert.equal(events.filter((event) => event.status === "test_events_sent").length, 1);
  assert.deepEqual([...app.agents], ["commish-setup"]);
  // The Stripe key and the project's own ID for a person's subscription stay here.
  assert(!server.state.requests.some(({ text }) => /sk_test|sub_f1|whsec/.test(text)));
  assert(!`${out}${JSON.stringify(events)}`.includes("sk_test"));
  const last = server.state.progress.at(-1);
  assert.equal(last.appUrl, app.url);
  assert.equal(last.code, "theo");
  for (const step of Object.values(last.steps)) assert.equal(step.status, "done");

  // Run again, the old reward only counts while everything still works.
  // It ends once it is earned, so only the other answer waits this long.
  const again = async (wait) => {
    const text = [];
    const code = await runAddCommand(
      ["referrals", "--json", "--wait", wait, "--api-url", server.url, "--app-url", app.url],
      {
        root: project.root,
        signals: new EventEmitter(),
        tools,
        out: (line) => text.push(line),
        diagnostic: () => {},
      },
    );
    return [code, JSON.parse(text.join("")).status];
  };
  assert.deepEqual(await again("30"), [0, "earned"]);
  app.mode = "off";
  assert.deepEqual(await again("3"), [2, "waiting"]);
});

/** A project whose five things all work, and what its app and Stripe say to Commish. */
async function working(t, reward) {
  const project = referralsApp(t, {
    files: {
      ".env.local": "STRIPE_SECRET_KEY=sk_test_fixture000\nSTRIPE_WEBHOOK_SECRET=whsec_1\n",
    },
  });
  const server = await startReferralsServer({ ...(reward ? { reward } : {}) });
  t.after(server.close);
  server.state.checks = 1;
  const app = await runningApp(t, () => [...server.state.keys][0]);
  const stripe = await stripeAccount(t);
  const report = async (path, body) => {
    const [key] = server.state.keys;
    const response = await fetch(`${server.apiUrl}/referrals${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, path);
  };
  const join = async (friendId) => {
    await report("/opens", { code: "theo" });
    await report("/friends", { code: "theo", friendId });
  };
  const pay = (friendId) =>
    report("/payments", {
      friendId,
      paymentId: "in_1",
      paidAt: new Date().toISOString(),
      amount: 1900,
      currency: "usd",
      sameCard: false,
    });
  const run = async (args, on = {}) => {
    const events = [];
    const out = [];
    const code = await runAddCommand(
      [
        "referrals",
        "--no-open",
        "--api-url",
        server.url,
        "--app-url",
        app.url,
        "--stripe-url",
        stripe.url,
        ...args,
      ],
      {
        root: project.root,
        signals: new EventEmitter(),
        launch: fakeInstaller(project).launch,
        tools: none,
        out: (text) => {
          out.push(text);
          on.text?.(text);
        },
        diagnostic: (text) => {
          const event = { ...JSON.parse(text), at: Date.now() };
          events.push(event);
          on[event.status]?.(event);
        },
      },
    );
    const names = events
      .map((event) => event.status)
      .filter((status) => /ready|joined|trial|counted|paid/.test(status));
    return { code, events, names, text: out.join("\n") };
  };
  return { stripe, run, join, pay, project, server };
}
const notCounted =
  "Stripe ended the trial, but Commish hasn’t counted the payment. Your app’s own terminal says why, on a line that starts with “Commish:”. Then resend the event in Stripe.";

test("a payment that doesn’t arrive is said, and the run goes on once it does", {
  timeout: 90_000,
}, async (t) => {
  const { stripe, run, join, pay } = await working(t);
  const { code, events, names } = await run(["--json"], {
    ready: () => join("f1"),
    trial_not_found: () => stripe.subscriptions.push(trialing("f1")),
    payment_not_counted: () => pay("f1"),
  });
  assert.equal(code, 0);
  assert.deepEqual(names, [
    "ready",
    "friend_joined",
    "trial_not_found",
    "trial_ended",
    "payment_not_counted",
    "friend_paid",
  ]);
  const event = (status) => events.find((item) => item.status === status);
  assert.equal(event("payment_not_counted").guidance, notCounted);
  assert.match(event("trial_not_found").guidance, /no trial for this friend yet/);
  const waited = event("payment_not_counted").at - event("trial_ended").at;
  assert(waited >= 14_900 && waited < 20_000, `${waited}`);
});

const inUnits = { kind: "credits", friendAmount: 100, customerAmount: 500, unitName: null };
const writeRewards = (project) =>
  project.write(
    "lib/referrals.ts",
    project
      .read("lib/referrals.ts")
      .replace(/ {2}\/\/ commish:fill-in {2}(?:Add|Look).*\n.*\n/g, "  return true;\n"),
  );

test("a reward the app gives itself isn’t ready until its functions are written", {
  timeout: 60_000,
}, async (t) => {
  const { run, join, pay, project, server } = await working(t, inUnits);
  let blocked;
  const { code, events, names } = await run(["--json"], {
    step({ step, state }) {
      if (step !== "payments" || state !== "blocked") return;
      setTimeout(() => {
        blocked = server.state.progress.at(-1).steps.payments;
        writeRewards(project);
      }, 1000);
    },
    ready: () => join("f1"),
    friend_joined: () => pay("f1"),
  });
  assert.equal(code, 0);
  assert.deepEqual(blocked, {
    status: "blocked",
    detail: "lib/referrals.ts",
    reason: "edit_needed",
  });
  const asked = events.filter(({ status }) => status === "edit_needed");
  assert.deepEqual(
    asked.map(({ step, file, instruction }) => [step, file, /make (\w+)/.exec(instruction)[1]]),
    [
      ["payments", "lib/referrals.ts", "giveReward"],
      ["payments", "lib/referrals.ts", "rewardGiven"],
    ],
  );
  assert.deepEqual(names, ["ready", "friend_joined", "friend_paid"]);
});

test("a reward that changes while the command runs brings its own instruction, said once", {
  timeout: 60_000,
}, async (t) => {
  const { run, join, pay, project, server } = await working(t);
  let written = false;
  const { code, text } = await run([], {
    text(line) {
      if (/Everything is connected/.test(line)) server.state.reward = inUnits;
      if (/make giveReward/.test(line))
        setTimeout(() => {
          writeRewards(project);
          written = true;
        }, 2500);
      if (written && /✓ Payments/.test(line)) void join("f1").then(() => pay("f1"));
    },
  });
  assert.equal(code, 0);
  assert.equal(text.match(/One change is yours to make/g).length, 1);
  assert.match(text, /✓ Theo earned 500 credits/);
});

test("run again, someone who already subscribed isn’t asked to do it once more", {
  timeout: 60_000,
}, async (t) => {
  const { stripe, run, join, pay } = await working(t);
  assert.equal((await run(["--json", "--wait", "1"])).code, 2);
  await join("f1");
  const early = await run(["--json", "--wait", "3"]);
  assert.deepEqual(early.names, ["friend_joined", "ready"]);
  assert.equal(early.events.find(({ status }) => status === "friend_joined").subscribed, undefined);

  stripe.subscriptions = [trialing("f1", { status: "active" })];
  const { text } = await run(["--wait", "3"]);
  assert.equal(text.replace(/\s+/g, " ").includes(notCounted), true, text);
  assert.match(text, /You signed up, and subscribed/);
  assert.doesNotMatch(text, /4242|new account/);
  const { code, names } = await run(["--json"], { payment_not_counted: () => pay("f1") });
  assert.equal(code, 0);
  assert.deepEqual(names, ["friend_joined", "payment_not_counted", "friend_paid"]);
  assert(!stripe.requests.some((line) => line.startsWith("POST")));
});

async function looking(t, { files, dependencies, tools, app } = {}) {
  const project = referralsApp(t, { files, dependencies });
  app ??= await runningApp(t);
  const checks = createChecks(project.root, { appUrl: app.url, code: "theo", signal, tools });
  return { project, app, look: async (heard = false) => (await checks.look(heard)).steps };
}
const env = (text) => ({ ".env.local": text });

test("an app that isn’t ready is told apart from one that isn’t running", async (t) => {
  const { app, look } = await looking(t, {
    tools: none,
    files: { "middleware.ts": "export default () => {};\n" },
  });
  const links = async () => (await look()).links;
  assert.equal((await links()).status, "done");
  app.mode = "off";
  assert.deepEqual((await links()).reason, "not_connected");
  assert.match((await links()).tip, /without its key/);
  app.mode = null;
  app.status = 500;
  assert.deepEqual((await links()).detail, "app/i/[code]/page.tsx");
  app.status = 307;
  const gate = await links();
  assert.deepEqual([gate.reason, gate.detail], ["edit_needed", "middleware.ts"]);
  assert.match(gate.snippet, /startsWith\("\/i\/"\)/);
  app.mode = "test";
  app.signUp = 500;
  assert.deepEqual((await look()).signups.detail, "lib/auth.ts");

  const closed = await looking(t, { tools: none, app: { url: "http://localhost:1" } });
  const steps = await closed.look();
  assert.deepEqual([steps.links.reason, steps.links.detail], ["app_not_running", "pnpm dev"]);
  assert.equal(steps.payments.status, "waiting");
});

test("another app with referrals isn’t taken for this one", async (t) => {
  const [mine, other] = ["m", "o"].map((letter) => `cm_test_rk_${letter.repeat(43)}`);
  const { app, look } = await looking(t, {
    tools: none,
    files: env(`COMMISH_REFERRALS_KEY=${mine}\n`),
  });
  app.keyOf = () => other;
  const { links, signups } = await look();
  assert.equal(links.reason, "not_connected");
  assert.match(links.tip, /If another app is running there, stop it/);
  assert.equal(signups.status, "waiting");
  app.keyOf = () => mine;
  assert.equal((await look()).links.status, "done");

  // The mark says nothing about the key, and a site in Live has none.
  const { project } = createReferrals({ key: mine });
  assert.match(project, /^[0-9a-f]{12}$/);
  assert(!mine.includes(project));
  assert.equal(createReferrals({ key: mine.replace("test", "live") }).project, null);
  assert.equal(createReferrals({ key: "" }).project, null);
});

test("while this app isn’t running, another one is never told to be started again", async (t) => {
  const [mine, other] = ["m", "o"].map((letter) => `cm_test_rk_${letter.repeat(43)}`);
  const project = referralsApp(t, { files: env(`COMMISH_REFERRALS_KEY=${mine}\n`) });
  const manifest = JSON.parse(project.read("package.json"));
  const start = (script) =>
    project.write("package.json", JSON.stringify({ ...manifest, scripts: { dev: script } }));
  // The other project's app is on the port Next.js takes first.
  const answers = { "http://localhost:3000": "off" };
  t.mock.method(globalThis, "fetch", async (url) => {
    const mode = answers[new URL(url).origin];
    if (!mode) throw new TypeError("fetch failed");
    const mark =
      mode === "test" ? ` data-project="${createReferrals({ key: other }).project}"` : "";
    return new Response(`<div data-referrals="${mode}"${mark}></div>`);
  });
  const links = async () => {
    const checks = createChecks(project.root, { code: "theo", signal, tools: none });
    return (await checks.look(false)).steps.links;
  };
  for (const mode of ["live", "off", "test"]) {
    answers["http://localhost:3000"] = mode;
    start("next dev -p 3100");
    const { reason, detail } = await links();
    assert.deepEqual([reason, detail], ["app_not_running", "pnpm dev"], mode);
  }
  // On the port this app would take, all that can be said is that it isn't this one.
  start("next dev");
  for (const mode of ["live", "test"]) {
    answers["http://localhost:3000"] = mode;
    assert.match((await links()).tip, /If another app is running there, stop it/, mode);
  }
  // Without a key it can be this one, also where Next.js moved on to the next port.
  answers["http://localhost:3001"] = "off";
  assert.match((await links()).tip, /without its key/);
});

test("the app is looked for at the port of the script that starts it", async (t) => {
  const app = await runningApp(t);
  const { port } = new URL(app.url);
  const project = referralsApp(t);
  const manifest = JSON.parse(project.read("package.json"));
  for (const scripts of [
    { dev: `next dev -p ${port}` },
    { "dev:web": `PORT=${port} next dev` },
    { develop: `node server.js --port=${port}` },
  ]) {
    project.write("package.json", JSON.stringify({ ...manifest, scripts }));
    const checks = createChecks(project.root, { code: "theo", signal, tools: none });
    assert.equal((await checks.look(false)).appUrl, app.url, JSON.stringify(scripts));
  }
});

test("each thing between Stripe and the app has its own fix", async (t) => {
  const app = await runningApp(t);
  const target = `${new URL(app.url).host}/api/stripe`;
  const payments = async (tools, files, heard) =>
    (await (await looking(t, { app, tools, files })).look(heard)).payments;
  const saved = env("STRIPE_WEBHOOK_SECRET=whsec_1\n");

  assert.equal((await payments(none, saved, true)).status, "done");
  const missing = await payments(none, saved);
  assert.deepEqual([missing.reason, missing.detail], ["stripe_cli_missing", undefined]);
  const quiet = await payments({ ...none, onPath: () => true }, {});
  assert.deepEqual([quiet.reason, quiet.detail], ["stripe_not_forwarding", target]);
  assert.match(quiet.tip, /STRIPE_WEBHOOK_SECRET in \.env\.local/);
  assert.equal(quiet.run, `stripe listen --forward-to ${target}`);
  assert.match(missing.run, /^stripe listen --all-snapshot --forward-to /);
  const newer = await payments(
    {
      onPath: () => true,
      runTool: async (_command, args) => helped(args, "--all-snapshot") ?? { code: 0, output: "" },
    },
    saved,
  );
  assert.equal(newer.run, `stripe listen --all-snapshot --forward-to ${target}`);
  assert.equal(newer.detail, `--all-snapshot --forward-to ${target}`);
  // Without an answer it takes a new version for granted, and asks again next time.
  let asked = 0;
  const { look } = await looking(t, {
    app,
    files: saved,
    tools: {
      onPath: () => true,
      runTool: async (_command, args) => {
        if (!helped(args)) return { code: 0, output: "" };
        asked += 1;
        return asked === 1 ? { code: null, output: "" } : helped(args);
      },
    },
  });
  assert.match((await look()).payments.run, /--all-snapshot/);
  assert.equal((await look()).payments.run, `stripe listen --forward-to ${target}`);
  await look();
  assert.equal(asked, 2);
  assert.match((await payments(forwarding("localhost:9/other"), saved)).tip, /somewhere else/);
  assert.match((await payments(forwarding(target), {})).tip, /can’t check/);

  const tools = forwarding(target);
  let time = 1_000_000;
  const project = referralsApp(t, { files: saved });
  const checks = createChecks(project.root, {
    appUrl: app.url,
    code: "theo",
    signal,
    tools,
    now: () => time,
  });
  const seen = [];
  for (let i = 0; i < 5; i += 1) {
    seen.push((await checks.look(false)).steps.payments);
    time += 30_000;
  }
  assert.deepEqual(
    seen.map((step) => step.status),
    ["working", "working", "working", "blocked", "blocked"],
  );
  assert.equal(tools.ran.filter((line) => line.startsWith("stripe")).length, 3);
  assert.match(seen.at(-1).tip, /didn’t accept them/);
  assert.equal(seen.at(-1).run, `stripe listen --forward-to ${target}`);
});

test("Stripe’s own tool never gets a key from the terminal, and no Live one gets near it", async (t) => {
  const app = await runningApp(t);
  const files = env("STRIPE_WEBHOOK_SECRET=whsec_1\n");
  exported(t, { STRIPE_API_KEY: "sk_live_12345678" });
  for (const key of ["sk_live_12345678", "rk_live_12345678", "something"]) {
    process.env.STRIPE_API_KEY = key;
    const tools = forwarding(`${new URL(app.url).host}/api/stripe`);
    const { look } = await looking(t, { app, tools, files });
    const { payments } = await look();
    assert.deepEqual(
      [payments.status, payments.reason, payments.detail],
      ["blocked", "not_connected", undefined],
    );
    assert.match(payments.tip, /^STRIPE_API_KEY in this terminal isn’t a test key/);
    assert(!JSON.stringify(payments).includes(key));
    assert.deepEqual(tools.ran, []);
  }
  process.env.STRIPE_API_KEY = "sk_test_12345678";
  const tools = forwarding(`${new URL(app.url).host}/api/stripe`);
  const { look } = await looking(t, { app, tools, files });
  assert.equal((await look()).payments.status, "working");
  assert.deepEqual(tools.ran.slice(1), ["stripe trigger customer.created"]);

  // The real way tools are started, with a stand-in that prints what it was given.
  const folder = referralsApp(t);
  folder.write("bin/stripe", '#!/bin/sh\necho "key:$STRIPE_API_KEY home:$HOME"\n');
  chmodSync(join(folder.root, "bin/stripe"), 0o755);
  process.env.PATH = `${join(folder.root, "bin")}${delimiter}${process.env.PATH}`;
  const { output } = await systemTools.runTool("stripe", ["trigger"], { timeout: 5000, signal });
  assert.equal(output, `key: home:${process.env.HOME}\n`);
});

test("--wait counts from the start: approval, a slow server and the app included", async (t) => {
  const pending = { ...setup, status: "pending" };
  const slow = Response.json(
    { error: { code: "rate_limited" } },
    { status: 429, headers: { "retry-after": "9000" } },
  );
  for (const answer of [pending, slow]) {
    const { code, receipt, ms, asked } = await runWith(
      t,
      { "POST /api/cli/referrals": pending, "GET /api/cli/referrals": answer },
      ["--wait", "1"],
    );
    assert.deepEqual([code, receipt.code], [2, "approval_pending"]);
    assert.match(receipt.guidance, /same link/);
    assert(asked.includes("GET /api/cli/referrals"));
    assert(ms < 4_000, `${ms}`);
  }
  const later = await runWith(
    t,
    { "POST /api/cli/referrals": setup, "POST /api/v1/referrals/links": slow },
    ["--wait", "1"],
  );
  assert.deepEqual([later.code, later.receipt.code], [2, "rate_limited"]);
  assert(later.ms < 4_000, `${later.ms}`);

  // An app that takes a request and never answers doesn't hold the command either.
  const silent = await listen(t, () => {});
  const project = referralsApp(t);
  const until = Date.now() + 500;
  const started = Date.now();
  await createChecks(project.root, {
    appUrl: silent,
    code: "theo",
    signal,
    tools: none,
    until,
  }).look(false);
  assert(Date.now() - started < 8_000);
});

test("a server’s answer is used only in the forms the SDK itself holds it to", async (t) => {
  const codes = [
    "theo",
    "theo-2",
    "a1b",
    "ab",
    "-abc",
    "abc-",
    "a--b",
    "Theo",
    "../x",
    "a\u001b[2J",
    "x".repeat(40),
    "x".repeat(41),
  ];
  for (const code of codes) {
    const referrals = createReferrals({
      key: `cm_test_rk_${"k".repeat(43)}`,
      fetch: async () => Response.json({ data: { code, created: true } }),
    });
    const taken = await referrals.link({ customerId: "a" }).then(
      () => true,
      () => false,
    );
    assert.equal(isLinkCode(code), taken, code);
  }
  const { code, receipt, asked } = await runWith(t, {
    "POST /api/cli/referrals": setup,
    "POST /api/v1/referrals/links": { code: "../../settings?x=", created: true },
  });
  assert.deepEqual([code, receipt.code], [1, "invalid_response"]);
  assert(!asked.some((path) => path.endsWith("/progress")));
  for (const answer of [
    { referral: { opened: true, friendId: "a b", status: "joined" }, reward: null },
    {
      referral: { opened: true, friendId: null, status: null },
      reward: { kind: "months", friendAmount: "1", customerAmount: 1 },
    },
  ]) {
    const { receipt } = await runWith(t, {
      "POST /api/cli/referrals": setup,
      "POST /api/v1/referrals/links": { code: "theo", created: true },
      "POST /api/cli/referrals/progress": answer,
    });
    assert.equal(receipt.code, "invalid_response");
  }
});

test("a change by hand is noticed without running again", async (t) => {
  const { project, look } = await looking(t, {
    tools: none,
    files: {
      "lib/auth.ts":
        'import { betterAuth } from "better-auth";\nexport const auth = betterAuth(o);\n',
    },
  });
  const before = (await look()).signups;
  assert.deepEqual([before.reason, before.detail], ["edit_needed", "lib/auth.ts"]);
  assert.match(before.snippet, /friendJoined/);
  project.write("package.json", "{");
  assert.equal((await look()).signups.reason, "edit_needed");
  project.write("package.json", '{"dependencies":{"next":"16","better-auth":"1"}}');
  project.write(
    "lib/auth.ts",
    `${project.read("lib/auth.ts")}after(async (u) => friendJoined(u));\n`,
  );
  assert.equal((await look()).signups.status, "done");
});

test("a Stripe key is used only when every one of them is a test key", async (t) => {
  const key = (text) => stripeTestKey(referralsApp(t, { files: { ".env": text } }).root);
  assert.deepEqual(key("STRIPE_SECRET_KEY=sk_test_12345678\n"), { key: "sk_test_12345678" });
  assert.deepEqual(key("STRIPE_API_KEY='rk_test_12345678'\n"), { key: "rk_test_12345678" });
  assert.deepEqual(key("STRIPE_SECRET_KEY=sk_live_12345678\n"), { problem: "live_key" });
  assert.deepEqual(key("STRIPE_A=sk_test_12345678\nSTRIPE_B=rk_live_12345678\n"), {
    problem: "live_key",
  });
  // Next.js reads each of these in some environment, so each of them counts.
  for (const file of [
    ".env.production",
    ".env.production.local",
    ".env.development",
    ".env.test",
  ]) {
    const files = {
      ".env.local": "STRIPE_SECRET_KEY=sk_test_12345678\n",
      [file]: "STRIPE_SECRET_KEY=sk_live_12345678\n",
    };
    const { root } = referralsApp(t, { files });
    assert.deepEqual(stripeTestKey(root), { problem: "live_key" }, file);
  }
  exported(t, { STRIPE_SECRET_KEY: "rk_live_12345678" });
  assert.deepEqual(key("STRIPE_SECRET_KEY=sk_test_12345678\n"), { problem: "live_key" });
  process.env.STRIPE_SECRET_KEY = "sk_test_87654321";
  assert.deepEqual(key("STRIPE_SECRET_KEY=sk_test_12345678\n"), { key: "sk_test_87654321" });
  delete process.env.STRIPE_SECRET_KEY;
  assert.deepEqual(key("STRIPE_PUBLISHABLE_KEY=pk_test_12345678\nOTHER=sk_test_12345678\n"), {
    problem: "no_key",
  });

  const stripe = await stripeAccount(t);
  const end = (text, friendId = "f1") =>
    endTrial({
      root: referralsApp(t, { files: { ".env": text } }).root,
      friendId,
      stripeUrl: stripe.url,
      signal,
    });
  stripe.subscriptions = [trialing("f1")];
  assert.equal(await end("STRIPE_SECRET_KEY=sk_live_12345678\n"), "live_key");
  assert.deepEqual(stripe.requests, []);
  assert.equal(await end("STRIPE_SECRET_KEY=sk_test_12345678\n", "f2"), "not_found");
  assert.equal(await end("STRIPE_SECRET_KEY=sk_test_12345678\n"), "ended");
  stripe.refuse = true;
  assert.equal(await end("STRIPE_SECRET_KEY=sk_test_12345678\n"), "refused");
});

test("only this computer’s addresses are opened, and an app’s own script starts it", () => {
  assert.equal(localOrigin("http://localhost:3000/"), "http://localhost:3000");
  assert.equal(localOrigin("https://app.localhost"), "https://app.localhost");
  for (const url of [
    "http://example.com",
    "http://localhost.evil.com",
    "http://localhost:3000/a",
    "file:///",
    "x",
  ])
    assert.equal(localOrigin(url), null, url);
  const start = (scripts, manager = "pnpm") => startCommand({ manifest: { scripts }, manager });
  assert.equal(start({ dev: "next dev" }), "pnpm dev");
  assert.equal(start({ "dev:web": "next dev -p 4000" }, "npm"), "npm run dev:web");
  assert.equal(start({ build: "next build" }, "bun"), "bunx next dev");
});

test("a friend’s subscription is found behind many others", async (t) => {
  const project = referralsApp(t, { files: env("STRIPE_SECRET_KEY=sk_test_fixture000\n") });
  const stripe = await stripeAccount(t);
  const others = (status) =>
    Array.from({ length: 230 }, (_, i) => trialing(`${status}${i}`, { status }));
  const end = () => endTrial({ root: project.root, friendId: "f1", stripeUrl: stripe.url, signal });
  stripe.subscriptions = [...others("trialing"), ...others("active")];
  assert.equal(await end(), "not_found");
  assert.equal(stripe.requests.length, 6);
  stripe.subscriptions.push(trialing("f1"));
  assert.equal(await end(), "ended");
  assert.equal(await end(), "active");
});
