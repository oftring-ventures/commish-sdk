import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { argumentsFor, CliError, fail } from "./cli-http.mjs";
import { localOrigin } from "./referrals-checks.mjs";
import { changedLines } from "./referrals-edits.mjs";
import { followReferral } from "./referrals-follow.mjs";
import { change, explained, item, mark, wrap } from "./referrals-look.mjs";
import { foundIn, planReferrals, readProject } from "./referrals-project.mjs";
import {
  checkedRequest,
  defaultServer,
  referralsClient,
  runReferralsCommand,
  secondsFrom,
  serverFrom,
  sharedGuidance,
  waitForAnswer,
} from "./referrals-run.mjs";
import {
  checkValues,
  clearState,
  readState,
  savedKey,
  saveKey,
  startState,
  stateFile,
} from "./referrals-state.mjs";
import { readSetupFile, replaceSetupFile, writeSetupFile } from "./setup-files.mjs";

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
  meanings: {
    "--plan": "Shows every change first, and changes nothing.",
    "--name": "The name your customers know, if it isn’t the one this finds.",
    "--no-open": "Prints the page to open, and opens nothing itself.",
    "--app-url": "Where your app runs on this computer, if this doesn’t find it.",
    "--wait": "How long to stay, in seconds. An hour if you leave it out.",
    "--package": "A copy of @commish/sdk on this computer, not the one on npm.",
    "--api-url": "Another address for Commish.",
    "--stripe-url": "A stand-in for Stripe, for tests.",
    "--json": "Progress as JSON lines, and one receipt at the end.",
    "--non-interactive": "Asks for no key press. A person still opens the page.",
  },
  interpretation:
    "Nothing in your code changes before a person approves in the browser. Then it stays until the first reward is earned, for up to an hour or --wait, counted from the start: it checks each of the five things, says how to fix what is missing, and skips the waiting in Test. Rewards in months and dollars are given in Stripe; for any other kind it asks you to write giveReward and rewardGiven in lib/referrals. To see whether Stripe’s events arrive it has Stripe’s own command-line tool create up to three test customers. The free month is ended with your project’s own Stripe test key, from this computer. In your app, each payment of a friend is reported to Commish: the friend’s ID in your app, the payment’s ID, the time, the amount, the currency, how much went back later, and whether the card was one of the customer who shared, and never a name, an email address, a card or a Stripe key. Rerun the same command to go on where it stopped. With --json, progress goes to stderr as JSON lines and one receipt goes to stdout. The widget calls each friend “A friend” until friendNames in lib/referrals gives it their names. The key stays in .env.local, as COMMISH_REFERRALS_KEY, and in .commish/. It is never printed.",
  progressEvents: [
    "plan",
    "key_revoked",
    "authorization_required",
    "approved",
    "reward",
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
  ...sharedGuidance,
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
  env_value_shadowed: ({ name, file }) =>
    `${file.replace(/^y/, "Y")} sets another ${name}, and your app would use that one. Take it out there, then run this again.`,
  env_value_conflict: ({ name, file }) =>
    `${file} already has another ${name}. Remove that line, then run this again.`,
  invalid_referral_key:
    "This project’s Test key was revoked in Commish. Run this again to connect it again.",
  invalid_app_url: "--app-url needs an address on this computer, such as http://localhost:3000.",
  invalid_name: "A name needs 1 to 60 characters.",
  invalid_package: "--package needs the path of a .tgz file.",
  setup_conflict:
    "This project was connected under another name. Run this again with --name and that name.",
  install_failed: ({ run }) =>
    `@commish/sdk couldn’t be added. Run “${run}” to see why, then run this again.`,
  invalid_setup_progress: `${stateFile} can’t be read. Delete it, then run this again.`,
  invalid_arguments: "See “commish add referrals --help”.",
};
function checkedSetup(value) {
  if (value?.mode !== "test") fail("invalid_response");
  return checkedRequest(value, "rsr");
}

/** Asks for this project once, however often it is run, and waits for the answer. */
async function connect(root, options) {
  const { server, projectName, notify, signal, fetcher } = options;
  const saved = savedKey(root);
  checkValues(root, server, defaultServer);
  let state = readState(root);
  // Another server, or a key put in place by hand, starts from what is there now.
  if (
    state &&
    (state.server !== server || (saved && ![state.key, state.replaces].includes(saved)))
  ) {
    clearState(root);
    state = null;
  }
  state ??= startState(root, { projectName, server });
  let client = referralsClient(server, state.key, { fetcher, signal });
  const ask = async () =>
    checkedSetup(await client("POST", "/api/cli/referrals", { projectName: state.projectName }));
  const askAnew = (name) => {
    clearState(root);
    state = startState(root, { projectName: name, server, replaces: saved });
    client = referralsClient(server, state.key, { fetcher, signal });
    return ask();
  };
  let setup;
  try {
    setup = await ask();
  } catch (error) {
    if (error.message !== "invalid_referral_key") throw error;
    // Someone revoked this project's Test keys. A new one needs their approval again, for
    // the project it had: another name would be another project.
    notify({ status: "key_revoked" });
    setup = await askAnew(state.projectName);
  }
  // Nobody approved this key in time, so nothing works with it yet, also when it is saved.
  if (setup.status === "expired")
    setup = await askAnew(state.replaces ? state.projectName : projectName);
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
    setup = await waitForAnswer(setup, approvalUrl, {
      ...options,
      read: async () => checkedSetup(await client("GET", "/api/cli/referrals")),
    });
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
      installs: hasSdk(root) && !options.named ? null : "@commish/sdk",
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
  // What the business gives decides which function is the developer's to write.
  const given = (await client("GET", "/api/v1/referrals"))?.reward;
  const reward = given?.kind ?? null;
  if (given) notify({ status: "reward", reward: given });
  saveKey(root, state, defaultServer);
  notify({ status: "step_added", ...steps[0] });
  await install(root, project.manager, options, tools);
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
const units = { credits: "credit", gigabytes: "GB", seats: "seat" };
/** “a month”, “$10”, “3 exports”: in the words the widget uses, from templates/words.ts. */
function amountOf({ kind, unitName }, amount) {
  const cents = kind === "dollars" && !Number.isInteger(amount) ? 2 : 0;
  const digits = amount.toLocaleString("en-US", { minimumFractionDigits: cents });
  if (kind === "months") return amount === 1 ? "a month" : `${digits} months`;
  if (kind === "dollars") return `$${digits}`;
  const word = (units[kind] ?? unitName ?? "reward")
    .trim()
    .replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase());
  if (!/[a-z]$/.test(word)) return `${digits} ${word}`;
  if (amount === 1) return `${digits} ${word.replace(/([^s])s$/, "$1")}`;
  return `${digits} ${word.endsWith("s") ? word : `${word}s`}`;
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
    key_revoked: () => [
      "",
      ...wrap(
        "This project’s Test key was revoked in Commish. This connects it again with a new one.",
        look,
      ),
    ],
    authorization_required: ({ approvalUrl, pairingCode }) => [
      "",
      "Nothing in your code has changed yet. Sign up for Commish to go ahead, in Test.",
      "",
      interactive ? "Press Enter to open this page:" : "Open this page:",
      `  ${look.bold(approvalUrl)}`,
      `It should show ${look.bold(pairingCode)}. Waiting for you there…`,
    ],
    approved: ({ projectName }) => ["", `${projectName} is connected.`, ""],
    reward: ({ reward }) => {
      const after = { months: " free", dollars: " off" }[reward.kind] ?? "";
      const [friend, customer] = [reward.friendAmount, reward.customerAmount].map(
        (amount) => amountOf(reward, amount) + after,
      );
      return [
        `Each friend gets ${friend}, and the customer gets ${customer}.`,
        "Change it any time in Commish.",
        "",
      ];
    },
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
      ...wrap(
        `Everything is connected. Now be the first friend of ${customerName}, a made-up customer: open their link in your own app, and sign up with a new account.`,
        look,
      ),
      `  ${look.bold(link)}`,
      "This waits for you, and goes on by itself.",
      "",
    ],
    link_opened: ({ customerName }) => [`  ✓ You opened ${customerName}’s link`],
    friend_joined: ({ subscribed }) =>
      subscribed
        ? ["  ✓ You signed up, and subscribed"]
        : [
            "  ✓ You signed up",
            "",
            "Next, start a subscription with that new account. Use Stripe’s test card:",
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
      ...explained(result),
      "",
      ...wrap(result.interpretation, look),
    ];
  if (result.status === "plan")
    return [
      "",
      ...(result.installs
        ? [`It installs ${result.installs} too, in package.json and your lockfile.`, ""]
        : []),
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
      `  ✓ ${result.customerName} earned ${amountOf(result.reward, result.reward.customerAmount)}`,
      "",
      `Referrals work in ${result.projectName}, from the link to the reward. This was Test:`,
      "customers get links once you go Live. When you’re ready for that, commit what was",
      "added and run:",
      `  ${look.bold("npx commish@latest keys --live")}`,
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
  const server = serverFrom(values["api-url"] ?? defaultServer);
  const [appUrl, stripeUrl] = [values["app-url"], values["stripe-url"]].map((value) =>
    value === undefined ? undefined : (localOrigin(value) ?? fail("invalid_app_url")),
  );
  return {
    appUrl,
    stripeUrl,
    waitSeconds: secondsFrom(values.wait),
    name: values.name,
    plan: values.plan === true,
    noOpen: values["no-open"] === true,
    nonInteractive: values["non-interactive"] === true,
    server,
    spec: spec ?? `@commish/sdk@${manifest.version}`,
    named: spec !== null,
  };
}

/** The command as the terminal runs it. Tests give it other tools and streams. */
export const runAddCommand = (args, io) =>
  runReferralsCommand(
    args,
    {
      help: addHelp,
      optionsFrom,
      run: addReferrals,
      eventText: terminalText,
      resultText,
      guidance,
    },
    io,
  );
