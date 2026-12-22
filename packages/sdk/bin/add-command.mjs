import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import manifest from "../package.json" with { type: "json" };
import { argumentsFor, CliError, errorReceipt, fail, requestJson } from "./cli-http.mjs";
import { localOrigin } from "./referrals-checks.mjs";
import { changedLines } from "./referrals-edits.mjs";
import { followReferral } from "./referrals-follow.mjs";
import { change, item, lookFor, mark, wrap } from "./referrals-look.mjs";
import { foundIn, planReferrals, readProject } from "./referrals-project.mjs";
import {
  checkValues,
  clearState,
  readState,
  savedKey,
  saveKey,
  startState,
} from "./referrals-state.mjs";
import { openSetupBrowser } from "./setup-authorization.mjs";
import { readSetupFile, replaceSetupFile, writeSetupFile } from "./setup-files.mjs";
import { setupAppOrigin } from "./setup-progress.mjs";

const defaultServer = "https://app.commish.sh";
export const addHelp = () => ({
  version: 1,
  status: "help",
  command: "add referrals [options]",
  adds: "A referral widget for a Next.js App Router project, in Test: files you own, and a line where your app signs people up, starts a Checkout and hears from Stripe.",
  flags: [
    "--plan",
    "--name <your app’s name>",
    "--no-open",
    "--app-url <http://localhost:…>",
    "--wait <seconds>",
    "--package <path to a .tgz of @commish/sdk>",
    "--api-url <url>",
    "--stripe-url <http://localhost:…, for tests>",
    "--json",
    "--non-interactive",
  ],
  interpretation:
    "Nothing in your code changes before a person approves in the browser. Then it stays until the first reward is earned, for up to an hour or --wait, counted from the start: it checks each of the five things, says how to fix what is missing, and skips the waiting in Test. Rewards in months and dollars are given in Stripe; for any other kind it asks you to write giveReward and rewardGiven in lib/referrals. To see whether Stripe’s events arrive it has Stripe’s own command-line tool create up to three test customers. The free month is ended with your project’s own Stripe test key, from this computer. In your app, each payment of a friend is reported to Commish: the friend’s ID in your app, the payment’s ID, the time, the amount, the currency, how much went back later, and whether the card was one of the customer who shared, and never a name, an email address, a card or a Stripe key. Rerun the same command to go on where it stopped. With --json, progress goes to stderr as JSON lines and one receipt goes to stdout. The key stays in .env.local and .commish/, and is never printed.",
  progressEvents: [
    "plan",
    "authorization_required",
    "approved",
    "installing",
    "change",
    "step_added",
    "edit_needed",
    "checking",
    "step",
    "test_events_sent",
    "ready",
    "link_opened",
    "friend_joined",
    "trial_ended",
    "trial_not_ended",
    "trial_not_found",
    "payment_not_counted",
    "friend_paid",
    "refund_days_skipped",
    "no_reward",
  ],
  exitCodes: {
    0: "plan_or_reward_earned",
    1: "error",
    2: "resumable_action_needed",
    130: "interrupted",
  },
});

const guidance = {
  project_not_found: "There’s no package.json here. Run this in your app’s folder.",
  invalid_package_json: "This folder’s package.json can’t be read.",
  unsupported_framework:
    "Referrals can be added to Next.js apps that use the App Router. This project doesn’t use Next.js.",
  unsupported_next_version: ({ version }) =>
    `Referrals need Next.js 15.1 or later. This project has ${version}.`,
  app_router_missing: "This project has no app folder. Referrals need the Next.js App Router.",
  root_layout_missing:
    "Referrals need one root layout, in app/layout or in a single route group. This project has none, or several.",
  base_path_unsupported: ({ file }) =>
    `${file} sets a basePath. Links like /i/theo don’t work under one.`,
  dependencies_missing: ({ run }) => `Install your project’s packages first: ${run}`,
  project_too_large: "This folder holds too many files to read. Run this in your app’s own folder.",
  file_conflict: ({ files }) =>
    `These files are in the way: ${files.join(", ")}. Move or rename them, then run this again.`,
  linked_path: ({ path }) =>
    `${path} is a link to another place, and this command only writes inside your project. Put a real file or folder there, then run this again.`,
  env_file_not_ignored:
    "Git doesn’t ignore .env.local, so your key could be committed. Add .env.local to .gitignore, then run this again.",
  env_file_tracked:
    "Git tracks .env.local, so your key could be committed. Stop tracking it with “git rm --cached .env.local”, then run this again.",
  live_key_found: ({ file }) =>
    `COMMISH_REFERRALS_KEY in ${file} is a Live key. This command only works in Test, so it changed nothing.`,
  invalid_saved_key:
    "COMMISH_REFERRALS_KEY in .env.local isn’t a Test key from this command. Remove that line, then run this again.",
  env_value_shadowed: ({ name, file }) =>
    `${file.replace(/^y/, "Y")} sets another ${name}, and your app would use that one. Take it out there, then run this again.`,
  env_value_conflict: ({ name, file }) =>
    `${file} already has another ${name}. Remove that line, then run this again.`,
  invalid_api_key:
    "Commish no longer knows this project’s key. Remove COMMISH_REFERRALS_KEY from .env.local, then run this again.",
  invalid_app_url: "--app-url needs an address on this computer, such as http://localhost:3000.",
  invalid_name: "A name needs 1 to 60 characters.",
  invalid_package: "--package needs the path of a .tgz file.",
  setup_conflict:
    "This project was connected under another name. Run this again with --name and that name.",
  approval_pending:
    "Nobody has approved this in the browser yet. Run this again to go on with the same link.",
  invalid_response: "Commish answered with something this command can’t use. Run this again.",
  setup_denied: "The request was refused in the browser. Run this again to start over.",
  setup_expired: "The link wasn’t used within an hour. Run this again for a new one.",
  install_failed: ({ run }) =>
    `@commish/sdk couldn’t be added. Run “${run}” to see why, then run this again.`,
  setup_file_conflict: "A file changed while this was running. Run this again to go on.",
  setup_state_not_ignored:
    "Git doesn’t ignore .commish/. Add it to .gitignore, then run this again.",
  setup_state_tracked: "Git tracks .commish/, which holds private keys. Stop tracking it first.",
  invalid_setup_progress:
    ".commish/referrals/setup.json can’t be read. Delete it, then run this again.",
  service_unavailable: "Commish didn’t answer. Run this again to go on where it stopped.",
  rate_limited: "Too many requests. Wait a minute, then run this again.",
  interrupted: "Stopped. Run this again to go on where it stopped.",
  invalid_arguments: "See “commish add referrals --help”.",
};
const guide = (code, detail) => {
  const text = guidance[code];
  return typeof text === "function" ? text(detail) : text;
};
const resumable = new Set([
  "approval_pending",
  "setup_expired",
  "service_unavailable",
  "rate_limited",
]);

/** A server's words end up on a terminal, so nothing in them may steer it. */
function plain(value) {
  if (typeof value === "string")
    return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, "");
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, plain(item)]));
  return value;
}
export function referralsClient(server, key, { fetcher, signal } = {}) {
  return async (method, path, body) => {
    const answer = await requestJson(
      `${server}${path}`,
      {
        method,
        signal,
        headers: {
          authorization: `Bearer ${key}`,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      fetcher,
    );
    return plain(answer.body.data);
  };
}
function checkedSetup(value) {
  if (
    !/^rsr_[a-f0-9]{32}$/.test(value?.requestId ?? "") ||
    !/^[0-9A-F]{4}-[0-9A-F]{4}$/.test(value.pairingCode ?? "") ||
    !Number.isFinite(Date.parse(value.expiresAt)) ||
    value.mode !== "test" ||
    !["pending", "approved", "denied", "expired"].includes(value.status)
  )
    fail("invalid_response");
  return value;
}
const temporary = (error) =>
  error instanceof CliError &&
  (error.message === "service_unavailable" || error.detail.retryable === true);

/** Asks for this project once, however often it is run, and waits for the answer. */
async function connect(root, options) {
  const { server, projectName, until, open, notify, signal, sleep, fetcher } = options;
  const saved = savedKey(root);
  checkValues(root, server, defaultServer);
  let state = readState(root);
  // Another server, or a key put in place by hand, starts from what is there now.
  if (state && (state.server !== server || (saved && saved !== state.key))) {
    clearState(root);
    state = null;
  }
  state ??= startState(root, { projectName, server });
  let client = referralsClient(server, state.key, { fetcher, signal });
  const ask = async () =>
    checkedSetup(await client("POST", "/api/cli/referrals", { projectName: state.projectName }));
  let setup = await ask();
  if (setup.status === "expired" && !saved) {
    clearState(root);
    state = startState(root, { projectName, server });
    client = referralsClient(server, state.key, { fetcher, signal });
    setup = await ask();
  }
  const refused = () => {
    if (setup.status === "denied") {
      clearState(root);
      fail("setup_denied");
    }
    if (setup.status === "expired") fail("setup_expired");
  };
  refused();
  if (setup.status === "pending") {
    const approvalUrl = `${server}/cli/referrals/${setup.requestId}`;
    notify({
      status: "authorization_required",
      approvalUrl,
      pairingCode: setup.pairingCode,
      requestExpiresAt: setup.expiresAt,
    });
    const done = open(approvalUrl);
    try {
      const pause = (ms) =>
        sleep(Math.max(0, Math.min(ms, Math.min(until, Date.parse(setup.expiresAt)) - Date.now())));
      while (setup.status === "pending") {
        await pause(2000);
        if (Date.now() >= Date.parse(setup.expiresAt)) fail("setup_expired");
        try {
          setup = checkedSetup(await client("GET", "/api/cli/referrals"));
        } catch (error) {
          if (!temporary(error)) throw error;
          await pause((error.detail.retryAfter ?? 5) * 1000);
        }
        if (setup.status === "pending" && Date.now() >= until) fail("approval_pending");
      }
    } finally {
      done();
    }
    refused();
  }
  notify({ status: "approved", projectName: setup.projectName });
  return { state, client };
}

/** Whether the project already has a copy of the SDK with the referral helpers. */
function hasSdk(root) {
  try {
    const own = JSON.parse(readSetupFile(root, "package.json", { profile: "configuration" }));
    if (!own.dependencies?.["@commish/sdk"]) return false;
  } catch {
    return false;
  }
  for (let folder = realpathSync(root); ; folder = dirname(folder)) {
    const path = "node_modules/@commish/sdk";
    if (existsSync(join(folder, path))) return existsSync(join(folder, path, "dist/referrals.js"));
    if (dirname(folder) === folder) return false;
  }
}
const adders = {
  pnpm: ["add", "--save-exact"],
  npm: ["install", "--save-exact"],
  yarn: ["add", "--exact"],
  bun: ["add", "--exact"],
};
async function install(root, manager, { spec, named }, { notify, signal, launch = spawn }) {
  // One that was named can hold something else than the one that is there.
  if (hasSdk(root) && !named) return;
  const here = manager === "pnpm" && existsSync(join(root, "pnpm-workspace.yaml"));
  const args = [...adders[manager], ...(here ? ["--workspace-root"] : []), spec];
  const run = [manager, ...args].join(" ");
  notify({ status: "installing", run });
  const code = await new Promise((settle) => {
    const child = launch(manager, args, { cwd: root, stdio: "ignore", shell: false, signal });
    child.once("error", () => settle(1));
    child.once("exit", settle);
  });
  if (signal.aborted) fail("interrupted");
  if (code !== 0 || !hasSdk(root)) throw new CliError("install_failed", { run });
}

const plainChange = ({ path, before, after }) => ({
  status: "change",
  path,
  lines: changedLines(before, after).map(([sign, number, text]) => `${sign}${number} ${text}`),
});
/** Writes what is missing, one whole file at a time, so a stopped run can go on. */
function write(root, name, reward, notify) {
  let plan = planReferrals(readProject(root, { name }), reward);
  for (const { path, body } of plan.files.filter((file) => !file.exists))
    writeSetupFile(root, path, body, { directoryMode: 0o755 });
  for (let round = 0; round < 50; round += 1) {
    // Read again after each change, because two of them can be in one file.
    plan = planReferrals(readProject(root, { name }), reward);
    const [edit] = plan.steps.flatMap((step) => step.edits);
    if (!edit) return plan;
    notify({ ...plainChange(edit), edit });
    replaceSetupFile(root, edit.path, edit.before, edit.after);
  }
  return fail("setup_file_conflict");
}

const publicStep = ({ id, title, file, missing }) => ({
  step: id,
  title,
  file,
  ...(missing.length ? { byHand: missing } : {}),
});
export async function addReferrals(root, options, tools) {
  const { notify } = tools;
  const until = Date.now() + options.waitSeconds * 1000;
  const project = readProject(root, { name: options.name });
  const plan = planReferrals(project);
  const steps = plan.steps.map(publicStep);
  notify({ status: "plan", projectName: plan.appName, found: foundIn(project), steps });
  if (options.plan)
    return {
      version: 1,
      status: "plan",
      mutations: false,
      projectName: plan.appName,
      found: foundIn(project),
      steps,
      newFiles: plan.files.filter((file) => !file.exists).map(({ path }) => path),
      changes: plan.steps
        .flatMap((step) => step.edits)
        .map(plainChange)
        .map(({ path, lines }) => ({ path, lines })),
      edits: plan.steps.flatMap((step) => step.edits),
    };
  const { state, client } = await connect(root, {
    ...options,
    ...tools,
    until,
    projectName: plan.appName,
  });
  saveKey(root, state, defaultServer);
  notify({ status: "step_added", ...steps[0] });
  await install(root, project.manager, options, tools);
  // What the business gives decides which function is the developer's to write.
  const reward = (await client("GET", "/api/v1/referrals"))?.reward?.kind ?? null;
  const added = write(root, options.name, reward, notify);
  const missing = added.steps.flatMap((step) =>
    step.missing.map((todo) => ({ step: step.id, ...todo })),
  );
  for (const step of added.steps.slice(1))
    if (!step.missing.length) notify({ status: "step_added", ...publicStep(step) });
  for (const todo of missing) notify({ status: "edit_needed", ...todo });
  const { outcome, ...followed } = await followReferral(root, {
    ...options,
    ...tools,
    until,
    client,
    reward,
  });
  return {
    version: 1,
    status: outcome,
    mode: "test",
    projectName: state.projectName,
    ...followed,
  };
}

const stepTitles = {
  keys: "Test keys",
  widget: "The widget",
  links: "Customer links",
  signups: "Sign-ups",
  payments: "Payments",
};
const freeMonths = (n) => (n === 1 ? "free month" : `${n} free months`);
function gained({ kind, customerAmount: amount, unitName } = {}) {
  if (kind === "months") return amount === 1 ? "a month" : `${amount} months`;
  if (kind === "dollars") return `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
  const units = { credits: "credit", gigabytes: "GB", seats: "seat" };
  const unit = units[kind];
  if (!unit) return `${amount} ${unitName}`;
  return `${amount} ${unit}${amount === 1 || kind === "gigabytes" ? "" : "s"}`;
}
/** The same events, for a person. */
function terminalText(look, { interactive }) {
  const order = ["keys", "widget", "links", "signups", "payments"];
  const instructed = new Set();
  const byYou = ({ step, instruction, snippet }) => {
    if (instructed.has(instruction)) return [];
    instructed.add(instruction);
    return [
      "",
      ...item(look, order.indexOf(step), "!", "One change is yours to make"),
      ...wrap(instruction, look, "    "),
      "",
      ...snippet.split("\n").map((line) => `      ${line}`.trimEnd()),
    ];
  };
  const say = {
    plan: ({ found, steps }) => [
      ...mark(look),
      "",
      look.bold("Commish referrals"),
      "",
      `Found ${found.length > 1 ? `${found.slice(0, -1).join(", ")} and ${found.at(-1)}` : found[0]}.`,
      "",
      "This will add:",
      ...steps.flatMap((step, i) =>
        item(look, i, look.terminal ? "●" : "-", step.title, step.file),
      ),
    ],
    authorization_required: ({ approvalUrl, pairingCode }) => [
      "",
      "Nothing in your code has changed yet. Sign up to go ahead, in Test.",
      "",
      interactive ? "Press Enter to open this page:" : "Open this page:",
      `  ${look.bold(approvalUrl)}`,
      `It should show ${look.bold(pairingCode)}. Waiting for you there…`,
    ],
    approved: ({ projectName }) => ["", `${projectName} is connected.`, ""],
    installing: ({ run }) => [`  ${look.dim(`Running ${run}`)}`],
    change: ({ edit }) => [
      "",
      ...change(look, edit.path, changedLines(edit.before, edit.after)),
      "",
    ],
    step_added: ({ step, title, file }) => item(look, order.indexOf(step), "+", title, file),
    checking: () => ["", "Each one is checked off when it works."],
    step: ({ step, state, detail, tip, run, snippet, byHand }) => {
      const title = stepTitles[step];
      if (state === "done") return item(look, order.indexOf(step), "✓", title, detail);
      if (state !== "blocked") return [];
      // Most were said right after the files were added. A new kind of reward brings another.
      if (byHand) return byYou({ step, instruction: tip, snippet });
      return [
        "",
        ...item(look, order.indexOf(step), "!", title),
        ...wrap(tip, look, "    "),
        ...[run, snippet].filter(Boolean).map((line) => `      ${look.bold(line)}`),
        "",
      ];
    },
    test_events_sent: () => [
      "  Asking Stripe for a test event. This creates test customers in Stripe.",
    ],
    ready: ({ link, customerName }) => [
      "",
      `Everything works. Now be the first friend: open ${customerName}’s link in your own app,`,
      "and sign up with a new account.",
      `  ${look.bold(link)}`,
      "",
    ],
    link_opened: ({ customerName }) => [`  ✓ You opened ${customerName}’s link`],
    friend_joined: ({ subscribed }) =>
      subscribed
        ? ["  ✓ You signed up, and subscribed"]
        : [
            "  ✓ You signed up",
            "",
            "Next, start a subscription in your app, with Stripe’s test card:",
            `  ${look.bold("4242 4242 4242 4242")}, any later date and any three digits`,
            "",
          ],
    trial_ended: ({ months }) => [
      `  Skipping your ${freeMonths(months)}, because this is Test: ended the trial in Stripe`,
    ],
    trial_not_ended: ({ guidance: text }) => [
      "",
      ...wrap(`${text} End the trial in Stripe’s dashboard to go on.`, look),
    ],
    trial_not_found: ({ guidance: text }) => ["", ...wrap(text, look), ""],
    payment_not_counted: ({ guidance: text }) => ["", ...wrap(text, look), ""],
    friend_paid: () => ["  ✓ You paid"],
    refund_days_skipped: ({ days }) => [
      `  Skipping the ${days} days for refunds, because this is Test`,
    ],
    no_reward: ({ reason }) => [
      "",
      ...wrap(
        `${reason === "refunded" ? "That payment was refunded" : "That payment can’t earn a reward"}, so there’s none this time. Sign up with another new account to try again.`,
        look,
      ),
    ],
    edit_needed: byYou,
  };
  return (event) => say[event.status]?.(event) ?? [];
}
function resultText(result, look) {
  if (result.status === "help")
    return [
      `commish ${result.command}`,
      "",
      ...wrap(result.adds, look),
      "",
      ...result.flags.map((flag) => `  ${flag}`),
      "",
      ...wrap(result.interpretation, look),
    ];
  if (result.status === "plan")
    return [
      "",
      ...(result.newFiles.length
        ? ["New files, yours to change:", ...result.newFiles.map((path) => `  ${path}`), ""]
        : []),
      ...result.edits.flatMap(({ path, before, after }) => [
        ...change(look, path, changedLines(before, after)),
        "",
      ]),
      ...result.steps
        .flatMap((step) => step.byHand ?? [])
        .flatMap(({ instruction, snippet }) => [
          ...wrap(`Yours to do: ${instruction}`, look),
          "",
          ...snippet.split("\n").map((line) => `    ${line}`.trimEnd()),
          "",
        ]),
      "Nothing has changed. Run it again without --plan to go ahead.",
    ];
  if (result.status === "error") return ["", ...wrap(result.guidance ?? result.code, look)];
  if (result.status === "earned")
    return [
      `  ✓ ${result.customerName} earned ${gained(result.reward)}`,
      "",
      `Referrals work in ${result.projectName}, from the link to the reward.`,
    ];
  return ["", "Stopped waiting. Run this again to go on where it stopped."];
}

function optionsFrom(args) {
  const { values, positionals } = argumentsFor(
    args,
    ["name", "api-url", "app-url", "stripe-url", "wait", "package"],
    ["help", "json", "plan", "no-open", "non-interactive"],
  );
  if (values.help) return { help: true };
  if (positionals.join() !== "referrals") fail("invalid_arguments");
  const spec = values.package === undefined ? null : resolve(values.package);
  if (spec && !(spec.endsWith(".tgz") && existsSync(spec))) fail("invalid_package");
  let server;
  try {
    server = setupAppOrigin((values["api-url"] ?? defaultServer).replace(/\/api\/v1\/?$/, ""));
  } catch {
    fail("invalid_api_url");
  }
  const [appUrl, stripeUrl] = [values["app-url"], values["stripe-url"]].map((value) =>
    value === undefined ? undefined : (localOrigin(value) ?? fail("invalid_app_url")),
  );
  const wait = values.wait ?? "3600";
  if (!/^\d{1,5}$/.test(wait)) fail("invalid_arguments");
  return {
    appUrl,
    stripeUrl,
    waitSeconds: Number(wait),
    name: values.name,
    plan: values.plan === true,
    noOpen: values["no-open"] === true,
    nonInteractive: values["non-interactive"] === true,
    server,
    spec: spec ?? `@commish/sdk@${manifest.version}`,
    named: spec !== null,
  };
}

export async function runAddCommand(
  args,
  {
    root = process.cwd(),
    stdin = process.stdin,
    stdout = process.stdout,
    out = (value) => console.log(value),
    diagnostic = (value) => console.error(value),
    signals = process,
    env = process.env,
    openBrowser = openSetupBrowser,
    fetcher,
    launch,
    tools,
  } = {},
) {
  const controller = new AbortController();
  const { signal } = controller;
  const stopNow = () => controller.abort();
  const json = args.includes("--json");
  const look = lookFor(json ? null : stdout, env);
  const finish = ({ edits, ...result }) =>
    out(json ? JSON.stringify(result) : resultText({ ...result, edits }, look).join("\n"));
  // once: a second signal is no longer intercepted and ends the process immediately.
  signals.once("SIGINT", stopNow);
  signals.once("SIGTERM", stopNow);
  try {
    const options = optionsFrom(args);
    if (options.help) {
      finish(addHelp());
      return 0;
    }
    const interactive =
      !json && !options.noOpen && !options.nonInteractive && look.terminal && stdin.isTTY === true;
    const text = terminalText(look, { interactive });
    let spaced = false;
    const result = await addReferrals(root, options, {
      signal,
      fetcher,
      launch,
      tools,
      sleep: (ms) =>
        delay(ms, undefined, { signal }).catch(() => {
          fail("interrupted");
        }),
      notify: ({ edit, ...event }) => {
        if (json) return diagnostic(JSON.stringify(event));
        const lines = text({ ...event, edit });
        // Parts that ask for room around them share one empty line.
        if (spaced && lines[0] === "") lines.shift();
        if (!lines.length) return;
        spaced = lines.at(-1) === "";
        out(lines.join("\n"));
      },
      // Enter opens the page. The terminal keeps waiting either way.
      open: (url) => {
        if (!interactive) return () => {};
        const entered = () => void openBrowser(url);
        stdin.on("data", entered);
        return () => {
          stdin.removeListener("data", entered);
          stdin.pause();
        };
      },
    });
    finish(result);
    return result.status === "waiting" ? 2 : 0;
  } catch (error) {
    const receipt = errorReceipt(signal.aborted ? new CliError("interrupted") : error);
    finish({ ...receipt, guidance: guide(receipt.code, receipt) });
    if (receipt.code === "interrupted") return 130;
    return resumable.has(receipt.code) || receipt.retryable ? 2 : 1;
  } finally {
    signals.removeListener("SIGINT", stopNow);
    signals.removeListener("SIGTERM", stopNow);
  }
}
