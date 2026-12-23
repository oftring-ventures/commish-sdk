import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runKeysCommand } from "../packages/sdk/bin/keys-command.mjs";
import { siteOrigin } from "../packages/sdk/bin/referrals-checks.mjs";
import { openDockerignore } from "../packages/sdk/bin/referrals-docker.mjs";
import { liveEvents } from "../packages/sdk/bin/referrals-live.mjs";
import { stateFrom, stateText } from "../packages/sdk/bin/referrals-state.mjs";
import { vercelLink } from "../packages/sdk/bin/referrals-vercel.mjs";
import { openSetupBrowser } from "../packages/sdk/bin/setup-authorization.mjs";
import { replaceSetupFile, writeSetupFile } from "../packages/sdk/bin/setup-files.mjs";
import { referralsApp } from "./fixtures/referrals-app.mjs";
import { startReferralsServer } from "./fixtures/referrals-server.mjs";

const standIn = fileURLToPath(new URL("./fixtures/vercel-stand-in.mjs", import.meta.url));
const testKey = `cm_test_rk_${"t".repeat(43)}`;
const liveKey = /cm_live_rk_[A-Za-z0-9_-]{43}/;
const statePath = ".commish/referrals/.env.live-state.local";
const keyPath = ".commish/referrals/.env.live.local";
const site = "https://driftnote.app";

/** A project that `add referrals` has set up, whose production is a function here. */
async function project(t, { files = {}, ...options } = {}) {
  const app = referralsApp(t, {
    files: { ".env.local": `COMMISH_REFERRALS_KEY=${testKey}\n`, ...files },
  });
  execFileSync("git", ["init", "-q"], { cwd: app.root });
  app.write(".gitignore", ".env*\nnode_modules\n.vercel\n");
  const server = await startReferralsServer({ keys: [testKey], ...options });
  t.after(server.close);
  const production = { key: null, visits: [], answer: null };
  /** The network: the site answers as the page of the SDK does, with whatever key it has. */
  const fetcher = async (address, init) => {
    const url = new URL(address);
    if (url.hostname === "127.0.0.1") return fetch(address, init);
    production.visits.push({ url: url.href, headers: init.headers, redirect: init.redirect });
    const own = production.answer?.(url);
    if (own) return own;
    const { key } = production;
    if (key)
      await fetch(`${server.apiUrl}/referrals/opens`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: '{"code":"commish-live"}',
      });
    return new Response(`<div data-referrals="${key?.slice(3, 7) ?? "off"}"></div>`);
  };
  const saved = () => (app.has(statePath) ? stateFrom(app.read(statePath)) : null);
  app.has = (path) => existsSync(join(app.root, path));
  const run = async (args = [], tools = {}) => {
    const said = { out: [], events: [] };
    const code = await runKeysCommand(
      [
        "--live",
        "--api-url",
        server.url,
        ...(args.includes("--wait") ? [] : ["--wait", "0"]),
        ...args,
      ],
      {
        root: app.root,
        signals: new EventEmitter(),
        fetcher,
        out: (text) => said.out.push(text),
        diagnostic: (text) => {
          const event = JSON.parse(text);
          said.events.push(event);
          tools.onEvent?.(event);
        },
        ...tools,
      },
    );
    const text = said.out.join("\n");
    assert.doesNotMatch(
      text + JSON.stringify(said.events),
      /cm_(?:live|test)_rk_/,
      "a key was shown",
    );
    return { code, text, ...said, receipt: args.includes("--json") ? JSON.parse(text) : null };
  };
  return { app, server, production, run, saved };
}
/** Links that project to a made-up Vercel account, with its tool installed in the project. */
function onVercel(t, app, { version = "54.1.0", ...changes } = {}) {
  const file = join(app.root, "node_modules/vercel-account.json");
  const account = {
    version,
    signedIn: true,
    projects: [
      {
        id: "prj_driftnote",
        name: "Driftnote",
        accountId: "team_1",
        envs: [],
        domains: [
          { name: "driftnote.vercel.app", verified: true },
          { name: "www.driftnote.app", verified: true, redirect: "driftnote.app" },
          { name: "d.app", verified: false },
          { name: "next.app", verified: true, gitBranch: "next" },
          { name: "driftnote.app", verified: true },
        ],
      },
    ],
    ...changes,
  };
  writeFileSync(file, JSON.stringify(account));
  app.write(".vercel/project.json", '{"projectId":"prj_driftnote","orgId":"team_1"}');
  mkdirSync(join(app.root, "node_modules/.bin"), { recursive: true });
  const tool = `#!/bin/sh\nexec "${process.execPath}" "${standIn}" "$@"\n`;
  writeFileSync(join(app.root, "node_modules/.bin/vercel"), tool, { mode: 0o755 });
  const before = { ...process.env };
  process.env.VERCEL_STAND_IN = file;
  t.after(() => {
    process.env = before;
  });
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  return {
    change: (update) => {
      const next = read();
      update(next);
      writeFileSync(file, JSON.stringify(next));
    },
    envs: () => read().projects[0].envs,
    saves: () => {
      const log = readFileSync(`${file}.log`, "utf8").trim().split("\n");
      return log.filter((line) => JSON.parse(line).args[0] === "env").length;
    },
    calls: () =>
      existsSync(`${file}.log`)
        ? readFileSync(`${file}.log`, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
  };
}
const gitStatus = (app) =>
  execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: app.root, encoding: "utf8" });

test("on Vercel: one key, for production only, through stdin, and done once the site uses it", async (t) => {
  const { app, server, production, run } = await project(t);
  const vercel = onVercel(t, app);
  process.env.VERCEL_PROJECT_ID = "prj_somebody_else";
  process.env.VERCEL_ORG_ID = "team_2";
  const before = gitStatus(app);
  const first = await run(["--json"]);
  assert.equal(first.code, 2, first.text);
  assert.deepEqual(first.receipt, {
    version: 1,
    status: "waiting",
    site,
    page: `${server.url}/dashboard/workspace/setup/wrk_fixture000001/referrals?project=app_fixture000001`,
  });
  assert.deepEqual(
    first.events.map(({ status }) => status),
    ["host_found", "authorization_required", "approved", "saved", "deploy_needed", "not_used_yet"],
  );
  assert.deepEqual(first.events[0], {
    status: "host_found",
    on: "vercel",
    projectName: "Driftnote",
    site,
    earlier: false,
  });
  assert.equal(first.events.at(-1).reason, "no_key");
  const [saved, ...others] = vercel.envs();
  assert.deepEqual(others, []);
  assert.match(saved.value, new RegExp(`^${liveKey.source}$`));
  assert.deepEqual([saved.type, saved.target], ["sensitive", ["production"]]);
  const calls = vercel.calls();
  for (const { args, env, cwd } of calls) {
    assert.doesNotMatch(args.join(" ") + JSON.stringify(env), liveKey);
    assert(!args.includes("--token"));
    assert.deepEqual([env.VERCEL_PROJECT_ID, env.VERCEL_ORG_ID], ["prj_driftnote", "team_1"]);
    assert.equal(cwd, realpathSync(app.root));
    assert(["--version", "api", "env"].includes(args[0]), args[0]);
  }
  assert.deepEqual(calls.find(({ args }) => args[0] === "env").args, [
    "env",
    "add",
    "COMMISH_REFERRALS_KEY",
    "production",
    "--sensitive",
    "--force",
    "--yes",
    "--non-interactive",
  ]);
  assert.equal(lstatSync(join(app.root, statePath)).mode & 0o777, 0o600);
  assert.equal(gitStatus(app), before);
  assert.match(app.read(".env.local"), new RegExp(`^COMMISH_REFERRALS_KEY=${testKey}\n$`));
  // Commish had only the hash until a person said yes, and learned where the key is.
  const requests = server.state.requests.filter(({ path }) => path.includes("/live"));
  assert.match(requests[0].text, /^\{"keyHash":"[a-f0-9]{64}"\}$/);
  assert.deepEqual(JSON.parse(requests.at(-2).text), { on: "vercel", site });

  // The same command after the deploy goes on with the same key and doesn’t save it twice.
  production.key = saved.value;
  const second = await run(["--json"]);
  assert.equal(second.code, 0, second.text);
  assert.deepEqual([second.receipt.status, second.receipt.live], ["in_use", false]);
  assert(!second.events.some(({ status }) => status === "authorization_required"));
  assert.equal(vercel.saves(), 1);
  assert.equal(server.state.live.size, 1);
  assert(!app.has(statePath));
  // Nothing secret went to the site, whose pages don't take this for a link preview.
  for (const { url, headers, redirect } of production.visits) {
    // Followed here one by one, and never by the network by itself.
    assert.equal(redirect, "manual");
    assert.equal(url, `${site}/i/commish-live`);
    assert.deepEqual(Object.keys(headers).sort(), ["accept", "user-agent"]);
    assert.doesNotMatch(
      headers["user-agent"],
      /bot|crawl|spider|preview|facebookexternalhit|whatsapp|commish-setup/i,
    );
  }
});

test("one run that stays sees the deploy, whatever Commish answers in between", async (t) => {
  const { app, server, production, run, saved } = await project(t);
  onVercel(t, app);
  server.state.suspended = true;
  const refused = await run(["--json"]);
  assert.deepEqual([refused.code, refused.receipt.code], [1, "workspace_suspended"]);
  assert.match(refused.receipt.guidance, /Open it in Commish/);
  server.state.suspended = false;
  const deploy = ({ status }) => {
    if (status === "deploy_needed") production.key = saved().key;
  };
  assert.equal((await run(["--json", "--wait", "30"], { onEvent: deploy })).code, 0);

  production.key = null;
  const outage = ({ status }) => status === "deploy_needed" && server.fail(/referrals\/live$/, 503);
  const waiting = await run(["--json"], { onEvent: outage });
  assert.deepEqual([waiting.code, waiting.receipt.status], [2, "waiting"]);
});

test("newer versions of Vercel’s tool are asked the way they document", async (t) => {
  const { app, run } = await project(t);
  const vercel = onVercel(t, app, { version: "70.2.1" });
  assert.equal((await run()).code, 2);
  assert.equal(vercel.envs().length, 1);
});

test("a person reads what is true, and what is left to do", async (t) => {
  const { app, production, run } = await project(t);
  onVercel(t, app);
  const { text } = await run();
  assert.match(text, /Found Driftnote on Vercel, at driftnote\.app\./);
  assert.match(text, /Nothing is saved before you allow it\./);
  assert.match(text, /✓ Saved 1 Live key on Vercel/);
  assert.match(text, /✓ Your repository is unchanged/);
  assert.match(text, /Now deploy driftnote\.app as you usually do/);
  for (const event of liveEvents) assert(text.includes(`\n  ${event}\n`), event);
  production.key = stateFrom(app.read(statePath)).key;
  const done = await run();
  assert.match(done.text, /✓ driftnote\.app uses the Live key/);
  assert.match(done.text, /Now press Go Live in Commish\./);
  // The README names the same events, so neither list goes stale.
  const readme = readFileSync(new URL("../packages/sdk/README.md", import.meta.url), "utf8");
  const table = /### Events from Stripe\n([\s\S]*?)\n### /.exec(readme)[1];
  const named = [...table.matchAll(/^\| (.*?) \|/gm)].flatMap(([, cell]) =>
    [...cell.matchAll(/`([a-z._]+)`/g)].map(([, name]) => name),
  );
  assert.deepEqual(named.sort(), [...liveEvents].sort());
});

test("what is missing on Vercel is named with the command for it, before anyone is asked", async (t) => {
  const cases = [
    [
      ({ app }) => rmSync(join(app.root, "node_modules/.bin/vercel")),
      "vercel_missing",
      /npm install --global vercel”/,
    ],
    [({ app }) => app.write(".vercel/project.json", "{}"), "vercel_not_linked", /“vercel link”/],
    [({ account }) => (account.signedIn = false), "vercel_signed_out", /“vercel login”/],
    [({ account }) => (account.version = "41.0.0"), "vercel_too_old", /vercel@latest/],
    [
      ({ app }) =>
        app.write(".vercel/project.json", '{"projectId":"prj_driftnote","orgId":"somebody"}'),
      "vercel_project_missing",
      /“vercel link”/,
    ],
    [
      ({ account }) => (account.projects[0].accountId = "team_9"),
      "vercel_project_missing",
      /“vercel link”/,
    ],
    [({ account }) => (account.failures = ["/env?"]), "vercel_unavailable", /Run this again/],
    [({ account }) => (account.projects[0].domains = []), "site_missing", /--site https:/],
  ];
  for (const [change, code, words] of cases) {
    const { app, server, run } = await project(t);
    const vercel = onVercel(t, app);
    vercel.change((account) => change({ app, account }));
    const { code: exit, receipt } = await run(["--json"], {
      tools: {
        ...(await import("../packages/sdk/bin/referrals-checks.mjs")).systemTools,
        onPath: () => false,
      },
    });
    assert.deepEqual([exit, receipt.code], [1, code]);
    assert.match(receipt.guidance, words);
    assert.equal(server.state.live.size, 0, code);
    assert(!app.has(statePath), code);
    assert(!vercel.calls().some(({ args }) => /^(?:login|link|deploy|env)$/.test(args[0])), code);
    if (code === "vercel_too_old") assert.equal(vercel.calls().length, 1);
  }
});

test("a key that covers other environments too is never written over", async (t) => {
  const { app, server, run } = await project(t);
  const shared = {
    key: "COMMISH_REFERRALS_KEY",
    value: testKey,
    type: "encrypted",
    target: ["production", "preview"],
  };
  const vercel = onVercel(t, app);
  vercel.change(({ projects }) => projects[0].envs.push(shared));
  const { receipt } = await run(["--json"]);
  assert.equal(receipt.code, "vercel_key_shared");
  assert.deepEqual(vercel.envs(), [shared]);
  assert.equal(server.state.live.size, 0);

  // It can also become so while a person is still reading in the browser.
  vercel.change(({ projects }) => {
    projects[0].envs = [];
  });
  const late = await run(["--json"], {
    onEvent: ({ status }) => {
      if (status === "approved") vercel.change(({ projects }) => projects[0].envs.push(shared));
    },
  });
  assert.equal(late.receipt.code, "vercel_key_shared");
  assert.deepEqual(vercel.envs(), [shared]);
});

test("a Live key that reaches other environments after it was saved is said on the next run", async (t) => {
  const { app, server, run, saved } = await project(t);
  const vercel = onVercel(t, app);
  assert.equal((await run()).code, 2);
  const { key } = saved();
  const cover = (target) =>
    vercel.change(({ projects }) => {
      projects[0].envs[0].target = target;
    });
  cover(["production", "preview"]);
  const { code, receipt } = await run(["--json"]);
  assert.deepEqual([code, receipt.code], [1, "vercel_key_spread"]);
  // Taking production off would leave the Live key where it doesn’t belong.
  assert.match((await run()).text.replace(/\s+/g, " "), /leave only production on it/);
  assert.deepEqual(
    vercel.envs().map(({ value }) => value),
    [key],
  );

  cover(["production"]);
  assert.equal((await run()).code, 2);
  assert.equal(saved().key, key);
  assert.equal(server.state.live.size, 1);
});

test("a failed save leaves the old key in place, shows nothing Vercel printed, and can go on", async (t) => {
  const { app, server, run, saved } = await project(t);
  const vercel = onVercel(t, app);
  const old = {
    key: "COMMISH_REFERRALS_KEY",
    value: "old",
    type: "encrypted",
    target: ["production"],
  };
  vercel.change((account) => {
    account.projects[0].envs.push(old, { ...old, value: testKey, target: ["preview"] });
    account.failures = ["env add"];
  });
  const { code, text } = await run();
  assert.equal(code, 1);
  assert.match(text, /Vercel didn’t confirm that it saved the key/);
  for (const word of ["\u001b", "owned"]) assert(!text.includes(word));
  assert.equal(vercel.envs()[0].value, "old");
  assert(!vercel.calls().some(({ args }) => /^(?:rm|remove)$/.test(args[1])));
  const { key } = saved();
  assert.equal([...server.state.live.values()][0].saved, null);
  vercel.change((account) => {
    account.failures = [];
  });
  assert.equal((await run()).code, 2);
  // The same key, and what the other environments have is as it was.
  assert.deepEqual(
    vercel.envs().map(({ value }) => value),
    [key, testKey],
  );
  assert.equal(server.state.live.size, 1);
});

test("another host gets a private file with one line, which goes once the site uses the key", async (t) => {
  const { app, server, production, run } = await project(t);
  const missing = await run(["--json"]);
  assert.deepEqual([missing.code, missing.receipt.code], [1, "site_missing"]);
  assert.equal(server.state.live.size, 0);
  const before = gitStatus(app);
  const { code, text } = await run(["--site", site]);
  assert.equal(code, 2);
  assert.match(
    text,
    /Copy the line in \.commish\/referrals\/\.env\.live\.local to your host’s production/,
  );
  const line = app.read(keyPath);
  assert.match(line, new RegExp(`^COMMISH_REFERRALS_KEY=${liveKey.source}\n$`));
  assert.equal(lstatSync(join(app.root, keyPath)).mode & 0o777, 0o600);
  assert.equal(gitStatus(app), before);
  assert.deepEqual([...server.state.live.values()][0].saved, { on: "file", site });
  // Deleted as asked, it doesn't come back. The address was said once.
  rmSync(join(app.root, keyPath));
  assert.match((await run()).text, /The file with the key is gone/);
  assert(!app.has(keyPath));
  // Unless it is asked for: then the same line is written again.
  assert.equal((await run(["--host", "other"])).code, 2);
  assert.equal(app.read(keyPath), line);
  production.key = line.trim().split("=")[1];
  assert.equal((await run()).code, 0);
  assert(!app.has(keyPath));
  assert(!app.has(statePath));
});

test("nothing is saved for a request that was refused, ran out or was replaced", async (t) => {
  for (const [how, code, exit] of [
    ["denied", "setup_denied", 1],
    ["expired", "setup_expired", 2],
    ["dropped", "live_key_dropped", 1],
  ]) {
    const { app, server, run } = await project(t, { approve: "by_hand" });
    const vercel = onVercel(t, app);
    const { receipt, ...said } = await run(["--json", "--wait", "30"], {
      onEvent: ({ status }) => {
        if (status !== "authorization_required") return;
        if (how === "dropped") server.state.live.clear();
        else server.answerLive(how);
      },
    });
    assert.deepEqual([receipt.code, said.code], [code, exit]);
    assert.deepEqual(vercel.envs(), [], how);
    assert(!app.has(statePath), how);
    assert(!app.has(keyPath), how);
  }
});

test("stopped while it waits for a person, the same command goes on with the same request", async (t) => {
  const { app, server, run, saved } = await project(t, { approve: "by_hand" });
  onVercel(t, app);
  const signals = new EventEmitter();
  const stopped = await run(["--json", "--wait", "30"], {
    signals,
    onEvent: ({ status }) => status === "authorization_required" && signals.emit("SIGINT"),
  });
  assert.deepEqual([stopped.code, stopped.receipt.code], [130, "interrupted"]);
  const { key } = saved();
  const waiting = await run(["--json"]);
  assert.deepEqual([waiting.code, waiting.receipt.code], [2, "approval_pending"]);
  server.answerLive();
  assert.equal((await run()).code, 2);
  assert.equal(saved().key, key);
  assert.equal(server.state.live.size, 1);
});

test("stopped after the key was saved, before Commish heard, it is told by the next run", async (t) => {
  const { app, server, run, saved } = await project(t);
  const vercel = onVercel(t, app);
  server.fail(/live\/saved/, 503);
  assert.equal((await run()).code, 2);
  assert.equal(saved().saved, "vercel");
  assert.equal((await run()).code, 2);
  assert.deepEqual([...server.state.live.values()][0].saved, { on: "vercel", site });
  assert.equal(vercel.saves(), 1);
});

test("no file that holds the key is uploaded by “vercel --prod” or seen by git", async (t) => {
  const { app, run } = await project(t);
  const holding = new Set();
  const look = (folder = ".commish") => {
    for (const entry of readdirSync(join(app.root, folder), { withFileTypes: true })) {
      const path = `${folder}/${entry.name}`;
      if (entry.isDirectory()) look(path);
      else if (liveKey.test(app.read(path))) holding.add(path);
    }
  };
  await run(["--site", site], { onEvent: () => look() });
  look();
  assert.deepEqual([...holding].sort(), [statePath, keyPath].sort());
  // What a crash can leave behind while a file is written.
  const written = [];
  const { linkSync, renameSync } = fs;
  const noted = (original) => (from, to) => {
    written.push(relative(realpathSync(app.root), realpathSync(from)));
    original(from, to);
  };
  t.mock.method(fs, "linkSync", noted(linkSync));
  t.mock.method(fs, "renameSync", noted(renameSync));
  syncBuiltinESMExports();
  try {
    writeSetupFile(app.root, ".commish/referrals/.env.x.local", "a", { privateFile: true });
    replaceSetupFile(app.root, ".commish/referrals/.env.x.local", "a", "b");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(written.length, 2);
  // The part of Vercel's own list about environment files, from the source of its
  // command-line tool, versions 54.1.0 and 65.16.0. Git reads patterns the same way.
  app.write("vercel-ignores", ".env.local\n.env.*.local\n");
  // Asked from a repository without rules of its own, so that only that list counts.
  const cwd = join(app.root, "elsewhere");
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  const list = `core.excludesFile=${join(app.root, "vercel-ignores")}`;
  const ignored = (paths) =>
    spawnSync("git", ["-c", list, "check-ignore", "--no-index", ...paths], { cwd })
      .stdout.toString()
      .trim()
      .split("\n");
  // The Test key's own file, from “commish add referrals”, stays out as well.
  const all = [...holding, ...written, ".commish/referrals/.env.setup.local"];
  assert.deepEqual(ignored(all), all);
  assert.deepEqual(ignored([".commish/referrals/live.json"]), [""]);
  assert.equal(gitStatus(app).includes(".commish"), false);
});

test("a Dockerfile whose build would copy the key is named before the deploy", async (t) => {
  const { app, run } = await project(t);
  const said = async () => {
    const { events } = await run(["--json", "--site", site]);
    const order = events.map(({ status }) => status);
    const at = order.indexOf("docker_copies_key");
    if (at >= 0) assert.equal(order[at + 1], "deploy_needed");
    return events[at]?.file ?? null;
  };
  assert.equal(await said(), null);
  app.write("Dockerfile", "COPY . .\n");
  assert.equal(await said(), ".dockerignore");
  const { text } = await run();
  assert.match(text, /Add \*\*\/\.commish to \.dockerignore first[\s\S]*Now deploy/);
  assert(!app.has(".dockerignore"));
  for (const [rules, covered] of [
    ["node_modules\n.git\n", false],
    ["# .commish\n", false],
    [".env*\n", false],
    [".env.*.local\n", false],
    [".commish/referrals/.env.live.local\n", false],
    ["**/.commish\n!.commish/referrals\n", false],
    [".commish\n", true],
    ["/.commish/\r\n", true],
    ["**/.commish\n", true],
    ["**/.env.*.local\n", true],
    ["*\n!app\n!package.json\n", true],
    [".*\n", true],
  ]) {
    app.write(".dockerignore", rules);
    assert.equal(await said(), covered ? null : ".dockerignore", rules);
  }
  // Docker prefers the list that belongs to one Dockerfile.
  app.write("Dockerfile.dockerignore", "node_modules\n");
  assert.equal(await said(), "Dockerfile.dockerignore");
});

test("a Dockerfile in its own folder is built from the project’s", (t) => {
  const app = referralsApp(t);
  const root = realpathSync(app.root);
  const open = () => openDockerignore(root, [root], [statePath]);
  mkdirSync(join(root, "docker"));
  assert.equal(open(), null);
  app.write("docker/Dockerfile", "");
  assert.equal(open(), ".dockerignore");
  app.write(".dockerignore", "**/.commish\n");
  assert.equal(open(), null);
  app.write("docker/Dockerfile.dockerignore", "node_modules\n");
  assert.equal(open(), "docker/Dockerfile.dockerignore");
});

test("a build that starts at the top of the repository counts too", (t) => {
  const app = referralsApp(t);
  mkdirSync(join(app.root, "apps/web"), { recursive: true });
  const top = realpathSync(app.root);
  const folders = [join(top, "apps/web"), top];
  const open = () => openDockerignore(folders[0], folders, [statePath]);
  app.write("Dockerfile", "");
  app.write(".dockerignore", ".commish\n");
  assert.equal(open(), "../../.dockerignore");
  app.write(".dockerignore", "**/.commish\n");
  assert.equal(open(), null);
});

test("a key that is gone from Vercel, or went to another project, is saved again", async (t) => {
  const { app, server, run, saved } = await project(t);
  const vercel = onVercel(t, app);
  await run();
  const { key } = saved();
  assert.equal(saved().savedTo, "prj_driftnote");
  const values = () => vercel.envs().map(({ value }) => value);

  // Still there: nothing is saved twice, and it says when that was.
  const later = await run();
  assert.equal(vercel.saves(), 1);
  assert.match(later.text, /goes on with the Live key from an earlier run/);
  assert.match(later.text, /✓ Saved earlier on Vercel/);
  assert.doesNotMatch(later.text, /Saved 1 Live key|marked sensitive/);

  // Deleted there: this can see it.
  vercel.change(({ projects }) => {
    projects[0].envs = [];
  });
  const again = await run();
  assert.match(again.text, /✓ Saved 1 Live key on Vercel/);
  assert.deepEqual(values(), [key]);

  // Written over there: Vercel doesn't show whose key it is, so a person says it.
  vercel.change(({ projects }) => {
    projects[0].envs[0].value = "somebody else’s";
  });
  assert.match((await run()).text, /Deployed already\? Run this again\s+with --host vercel/);
  assert.deepEqual(values(), ["somebody else’s"]);
  await run(["--host", "vercel"]);
  assert.deepEqual(values(), [key]);

  // Without an answer from Vercel, the wait goes on.
  vercel.change((account) => {
    account.signedIn = false;
  });
  assert.equal((await run()).code, 2);

  // Linked to another project: the same key goes there, and so does the address.
  vercel.change((account) => {
    account.signedIn = true;
    account.projects.push({
      id: "prj_shop",
      name: "Shop",
      accountId: "team_1",
      // Its production has a key already, and not this one.
      envs: [{ ...account.projects[0].envs[0], value: "the shop’s own" }],
      domains: [{ name: "shop.app", verified: true }],
    });
  });
  app.write(".vercel/project.json", '{"projectId":"prj_shop","orgId":"team_1"}');
  const moved = await run(["--json"]);
  assert.deepEqual([moved.receipt.site, saved().savedTo], ["https://shop.app", "prj_shop"]);
  assert.equal(moved.events.find(({ status }) => status === "saved").earlier, false);
  vercel.change(({ projects }) => {
    assert.equal(projects[1].envs[0].value, key);
  });
  assert.equal(server.state.live.size, 1);
  // An address a person gave stays, whatever the link says.
  await run(["--site", site]);
  app.write(".vercel/project.json", '{"projectId":"prj_driftnote","orgId":"team_1"}');
  await run();
  app.write(".vercel/project.json", '{"projectId":"prj_shop","orgId":"team_1"}');
  assert.equal((await run(["--json"])).receipt.site, site);
});

test("a key saved again after it was used is not taken for in use there", async (t) => {
  const { app, production, run, saved } = await project(t);
  const vercel = onVercel(t, app);
  await run();
  const { key } = saved();
  // The site uses it while no command runs. Then the link turns out to be the wrong one.
  production.key = key;
  await fetch(`${saved().server}/api/v1/referrals/opens`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: '{"code":"commish-live"}',
  });
  vercel.change((account) => {
    account.projects.push({
      id: "prj_shop",
      name: "Shop",
      accountId: "team_1",
      envs: [],
      domains: [{ name: "shop.app", verified: true }],
    });
  });
  app.write(".vercel/project.json", '{"projectId":"prj_shop","orgId":"team_1"}');
  const moved = await run(["--json"]);
  assert.equal(moved.code, 2);
  assert.deepEqual([moved.receipt.status, moved.receipt.reason], ["waiting", "used_before"]);
  assert.equal(moved.events.at(-1).status, "deploy_needed");
  assert.equal(saved().key, key);
  // By hand, the file stays for the person to copy.
  const byHand = await run(["--host", "other"]);
  assert.equal(byHand.code, 2);
  assert.match(
    byHand.text,
    /Copy the line in[\s\S]*Now deploy[\s\S]*run\s+this\s+again\s+to\s+finish/,
  );
  assert.doesNotMatch(byHand.text, /uses the Live key|This notices/);
  assert.match(app.read(keyPath), liveKey);
  // The next run finishes.
  assert.equal((await run()).code, 0);
  assert(!app.has(keyPath));
  assert(!app.has(statePath));
});

test("a run that finds another one has ended starts no new key", async (t) => {
  const { app, server, run } = await project(t);
  onVercel(t, app);
  await run();
  const onEvent = ({ status }) => {
    if (status === "host_found") rmSync(join(app.root, statePath), { force: true });
  };
  const { code, receipt } = await run(["--json"], { onEvent });
  assert.deepEqual([code, receipt.code], [1, "live_run_ended"]);
  assert.doesNotMatch(receipt.guidance, /run this again/i);
  assert.equal(server.state.live.size, 1);
  assert(!app.has(statePath));
});

test("a listing of the names in the private files shows no key", async (t) => {
  const { app, run, saved } = await project(t);
  onVercel(t, app);
  await run();
  const names = (path) => app.read(path).replace(/=.*/g, "");
  assert.match(app.read(statePath), liveKey);
  assert.equal(names(statePath), "COMMISH_SETUP\n");
  assert.equal(saved().version, 1);
  app.write(statePath, JSON.stringify(saved()));
  assert.equal((await run(["--json"])).receipt.code, "invalid_live_progress");
});

test("what a crash left of the key goes with it, and nothing else does", async (t) => {
  const { app, production, run, saved } = await project(t);
  onVercel(t, app);
  await run();
  const { key } = saved();
  const left = (name) => `.commish/referrals/.env.commish-setup-${name}.1234.local`;
  app.write(left(".env.live-state.local"), JSON.stringify({ key }));
  app.write(left(".env.live.local"), `COMMISH_REFERRALS_KEY=${key}\n`);
  app.write(left(".env.setup.local"), "somebody else’s");
  production.key = key;
  assert.equal((await run()).code, 0);
  assert(!app.has(left(".env.live-state.local")));
  assert(!app.has(left(".env.live.local")));
  assert(app.has(left(".env.setup.local")));
});

test("“marked sensitive” is only said when Vercel says it", async (t) => {
  const { app, run } = await project(t);
  const vercel = onVercel(t, app, { ignoresSensitive: true });
  const { text } = await run();
  assert.equal(vercel.envs()[0].type, "encrypted");
  assert.match(text, /✓ Saved 1 Live key on Vercel/);
  assert.doesNotMatch(text, /marked sensitive/);
  assert.match(text, /Vercel didn’t mark the key sensitive/);
  // As the text says: deleted there, the next run saves it as a sensitive one.
  vercel.change((account) => {
    account.ignoresSensitive = false;
    account.projects[0].envs = [];
  });
  assert.match((await run()).text, /for production, marked sensitive/);
});

test("each wait has a way on for someone who deployed already", async (t) => {
  for (const [mode, words] of [
    ["off", /doesn’t have the key yet/],
    ["test", /still uses your Test key/],
    ["live", /has a Live key, but hasn’t used this one yet/],
  ]) {
    const { app, production, run } = await project(t);
    production.answer = () => new Response(`<i data-referrals="${mode}">`);
    const flat = async (args) => (await run(args)).text.replace(/\s+/g, " ");
    const other = await flat(["--site", site]);
    assert.match(other, words);
    assert.match(other, /Deployed already\? Check that COMMISH_REFERRALS_KEY is with your host’s/);
    onVercel(t, app);
    const own = await flat(["--host", "vercel"]);
    assert.match(own, words);
    assert.match(own, /Deployed already\? Run this again with --host vercel/);
  }
});

test("two runs at once share one key", async (t) => {
  const { app, server, run } = await project(t);
  const vercel = onVercel(t, app);
  const both = await Promise.all([run(["--json"]), run(["--json"])]);
  assert.deepEqual(
    both.map(({ code }) => code),
    [2, 2],
    both.map(({ text }) => text).join(),
  );
  assert.equal(server.state.live.size, 1);
  assert.equal(vercel.envs().length, 1);
});

test("a key Commish dropped after it was saved is replaced by a new one", async (t) => {
  const { app, server, run, saved } = await project(t);
  const vercel = onVercel(t, app);
  await run();
  const { key } = saved();
  [...server.state.live.values()][0].status = "expired";
  assert.equal((await run(["--json"])).receipt.code, "live_key_dropped");
  assert.equal((await run()).code, 2);
  assert.notEqual(saved().key, key);
  assert.deepEqual(
    vercel.envs().map(({ value }) => value),
    [saved().key],
  );
});

test("after Go Live the same command replaces the key", async (t) => {
  const { app, server, production, run, saved } = await project(t);
  const vercel = onVercel(t, app);
  await run();
  production.key = saved().key;
  assert.equal((await run()).code, 0);
  [...server.state.live.values()][0].live = true;
  const again = await run(["--json"]);
  assert.equal(again.events.at(-1).reason, "live_key");
  assert.equal(server.state.live.size, 2);
  const [{ value }] = vercel.envs();
  assert.notEqual(value, production.key);
  production.key = value;
  assert.match((await run()).text, /The earlier key stops within an hour\./);
});

test("what the site answers explains the wait, and never ends it", async (t) => {
  const { app, production, run } = await project(t);
  onVercel(t, app);
  const redirect = (location, status = 308) =>
    new Response(null, { status, headers: { location } });
  const page = (body, status = 200) => new Response(body, { status });
  const cases = [
    [() => page('<i data-referrals="test">'), { reason: "test_key" }],
    // A page can claim anything. Only Commish knows.
    [() => page('<i data-referrals="live">'), { reason: "live_key" }],
    [() => page("<h1>Hello</h1>", 404), { reason: "no_page" }],
    [() => page("", 401), { reason: "locked" }],
    [
      () => redirect("https://other.example/i/x"),
      { reason: "redirected", to: "https://other.example" },
    ],
    [() => redirect("https://1.2.3.4/"), { reason: "redirected", to: null }],
    [() => redirect("http://driftnote.app/"), { reason: "redirected", to: null }],
    [() => redirect("/i/commish-live/"), { reason: "redirected", to: null }],
    [
      (url) =>
        url.hostname.startsWith("www.")
          ? page('<i data-referrals="off">')
          : redirect("https://www.driftnote.app/en"),
      { reason: "no_key" },
    ],
    [
      () => {
        throw new TypeError("offline");
      },
      { reason: "unreachable" },
    ],
  ];
  for (const [answer, expected] of cases) {
    production.answer = answer;
    production.visits.length = 0;
    const { code, events } = await run(["--json"]);
    assert.equal(code, 2);
    const { status, site: _, on: __, ...seen } = events.at(-1);
    assert.equal(status, "not_used_yet");
    assert.deepEqual(seen, expected);
    assert(production.visits.length <= 5);
    assert(production.visits.every(({ url }) => new URL(url).hostname.endsWith("driftnote.app")));
  }
});

test("a site is a public name over https, and nothing after it", async (t) => {
  assert.equal(siteOrigin("https://Driftnote.app/"), site);
  for (const wrong of [
    "http://driftnote.app",
    "https://driftnote.app/path",
    "https://driftnote.app:8443",
    "https://driftnote.app/?a=1",
    "https://me:pass@driftnote.app",
    "https://127.0.0.1",
    "https://2130706433",
    "https://[::1]",
    "https://localhost",
    "https://app.localhost",
    "driftnote.app",
    "",
  ])
    assert.equal(siteOrigin(wrong), null, wrong);
  const { app, server, run } = await project(t);
  assert.equal((await run(["--json", "--site", "https://1.2.3.4"])).receipt.code, "invalid_site");
  // An app on this computer is only good beside a stand-in for Commish on it.
  const said = [];
  await runKeysCommand(["--live", "--json", "--site", "http://localhost:3000"], {
    root: app.root,
    signals: new EventEmitter(),
    fetcher: () => assert.fail("nothing is asked"),
    out: (text) => said.push(JSON.parse(text).code),
  });
  assert.deepEqual(said, ["invalid_site"]);
  await run(["--json", "--site", "http://localhost:3000"]);
  assert.equal([...server.state.live.values()][0].saved.site, null);
});

test("a server’s and Vercel’s words can’t steer the terminal", async (t) => {
  const { app, server, run } = await project(t);
  onVercel(t, app).change(({ projects }) => {
    projects[0].name = "\u001b[2J\u001b]0;owned\u0007Drift\u202enote\nPress Enter";
    projects[0].domains.push({ name: "a.b\u001b[2J", verified: true });
  });
  const { text } = await run();
  assert(text.includes("Found DriftnotePress Enter on Vercel, at driftnote.app."), text);
  for (const code of ["\u001b", "\u0007", "\u202e"]) assert(!text.includes(code));
  // An address is only ever built from IDs in their known form.
  for (const request of server.state.live.values()) request.workspaceId = "wrk_1/../../evil?x=";
  assert.equal((await run(["--json"])).receipt.code, "invalid_response");
});

test("a key that ended when Live was turned off is not taken for one in use", async (t) => {
  const { app, server, production, run, saved } = await project(t);
  onVercel(t, app);
  await run();
  const { key } = saved();
  [...server.state.live.values()][0].used = true;
  server.turnOff();
  assert.equal((await run(["--json"])).receipt.code, "live_key_dropped");
  assert.equal((await run()).code, 2);
  assert.notEqual(saved().key, key);
  production.key = saved().key;
  assert.equal((await run(["--json"])).receipt.status, "in_use");
});

test("a revoked Test key is named, and the Live key it asked for stays", async (t) => {
  const { app, server, run, saved } = await project(t);
  onVercel(t, app);
  await run();
  const { key } = saved();
  server.revokeTestKeys();
  const revoked = await run(["--json"]);
  assert.deepEqual([revoked.code, revoked.receipt.code], [1, "test_key_revoked"]);
  assert.match(revoked.receipt.guidance, /add referrals/);
  // Connected again, it goes on with the same Live key.
  const [, before] = /COMMISH_REFERRALS_KEY=(\S+)/.exec(app.read(".env.local"));
  const now = `cm_test_rk_${"n".repeat(43)}`;
  app.write(".env.local", app.read(".env.local").replace(before, now));
  app.write(
    ".commish/referrals/.env.setup.local",
    stateText({
      version: 1,
      key: now,
      projectName: "Fixture",
      server: server.url,
      replaces: before,
    }),
  );
  chmodSync(join(app.root, ".commish/referrals/.env.setup.local"), 0o600);
  server.state.keys.add(now);
  for (const request of server.state.live.values()) request.project = now;
  assert.equal((await run(["--json"])).code, 2);
  assert.equal(saved().key, key);
  assert.equal(server.state.live.size, 1);
});

test("a key that ended before it was saved never reaches the host", async (t) => {
  const { app, server, run } = await project(t);
  const vercel = onVercel(t, app);
  server.state.approve = "by_hand";
  assert.equal((await run(["--json"])).receipt.code, "approval_pending");
  server.answerLive();
  server.turnOff();
  assert.equal((await run(["--json"])).receipt.code, "live_key_dropped");
  assert.deepEqual(vercel.envs(), []);
});

test("it needs the Test key, and refuses a Live one in the project", async (t) => {
  const { app, server, run } = await project(t);
  app.write(".env.local", "");
  const none = await run(["--json"]);
  assert.deepEqual([none.code, none.receipt.code], [1, "test_key_missing"]);
  assert.match(none.receipt.guidance, /add referrals/);
  app.write(".env.production", `COMMISH_REFERRALS_KEY=cm_live_rk_${"l".repeat(43)}\n`);
  const live = await run(["--json"]);
  assert.deepEqual([live.receipt.code, live.receipt.file], ["live_key_found", ".env.production"]);
  assert.equal(server.state.requests.length, 0);
});

test("the link of a Vercel monorepo names the project of this folder, or none", (t) => {
  const app = referralsApp(t);
  mkdirSync(join(app.root, ".git"));
  const web = join(app.root, "apps/web");
  app.write("apps/web/package.json", "{}");
  const link = (projects) =>
    app.write(".vercel/repo.json", JSON.stringify({ orgId: "team_1", projects }));
  const own = { id: "prj_web", directory: "apps/web" };
  link([{ id: "prj_root", directory: "." }, own, { id: "prj_we", directory: "apps/we" }]);
  assert.deepEqual(vercelLink(web), { projectId: "prj_web", orgId: "team_1" });
  link([own, { id: "prj_admin", directory: "apps/web" }]);
  assert.equal(vercelLink(web), null);
  link([{ id: "../../v1/x", directory: "." }]);
  assert.equal(vercelLink(web), null);
  app.write("apps/web/.vercel/project.json", '{"projectId":"prj_own","orgId":"team_2"}');
  assert.equal(vercelLink(web).projectId, "prj_own");
});

test("Enter opens the Go Live page of a project and nothing near it", async () => {
  const opened = [];
  const launch = (_command, args) => {
    opened.push(args.at(-1));
    const child = new EventEmitter();
    setImmediate(() => child.emit("exit", 0));
    return child;
  };
  const page = "https://app.commish.sh/dashboard/workspace/setup/wrk_fixture000001/referrals";
  assert.equal(await openSetupBrowser(`${page}?project=app_fixture000001`, { launch }), true);
  for (const wrong of [page, `${page}?project=app_1`, `${page}?project=app_fixture000001&x=1`])
    assert.equal(await openSetupBrowser(wrong, { launch }), false);
  assert.equal(opened.length, 1);
});
