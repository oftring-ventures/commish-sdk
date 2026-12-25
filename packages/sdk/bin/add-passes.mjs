import { basename } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { hasSdk, install, packageFrom, plainChange, writeChanges } from "./add-changes.mjs";
import { argumentsFor, fail } from "./cli-http.mjs";
import { requestOf } from "./pass-client.mjs";
import { planPasses } from "./passes-project.mjs";
import { changedLines } from "./referrals-edits.mjs";
import { change, explained, item, wrap } from "./referrals-look.mjs";
import { checkIgnored, checkPaths, foundIn, nameOf, readProject } from "./referrals-project.mjs";
import {
  defaultServer,
  referralsClient,
  runReferralsCommand,
  secondsFrom,
  serverFrom,
  sharedGuidance,
  waitForAnswer,
} from "./referrals-run.mjs";
import { passKeys } from "./referrals-state.mjs";
import { readSetupFile } from "./setup-files.mjs";

// Lets a business's own app give people what their pass says, without a code.
export const addPassesHelp = () => ({
  version: 1,
  status: "help",
  command: "add passes [options]",
  adds: "What a Next.js App Router project needs to let people in with their pass, without a code: three files you own, and one line in your layout.",
  flags: [
    "--plan",
    "--key-only",
    "--name <your app’s name>",
    "--no-open",
    "--wait <seconds>",
    "--package <path to a .tgz of @commish/sdk>",
    "--api-url <url>",
    "--json",
    "--non-interactive",
  ],
  meanings: {
    "--plan": "Shows every change first, and changes nothing.",
    "--key-only":
      "For an app that isn’t made with Next.js, in any language. Saves the key in .env.local and changes nothing else.",
    "--name": "The name you will know this app by in Commish, if it isn’t the one this finds.",
    "--no-open": "Prints the page to open, and opens nothing itself.",
    "--wait":
      "How long to wait for someone in the browser, in seconds. An hour if you leave it out.",
    "--package": "A copy of @commish/sdk on this computer, not the one on npm.",
    "--api-url": "Another address for Commish.",
    "--json": "Progress as JSON lines, and one receipt at the end.",
    "--non-interactive": "Asks for no key press. A person still opens the page.",
  },
  interpretation:
    "Nothing in your code changes before a person allows this app in the browser. Then it adds lib/passes, app/api/pass and components/pass-arrival, puts <PassArrival /> in your root layout, and saves COMMISH_PASSES_KEY in .env.local. That key can exchange a pass for what it gives, and nothing else. The button on a pass opens your website with ?pass= in the address. The files take it from there: once the person is signed in, they ask Commish what the pass gives and call givePass in lib/passes, which is yours to write. Commish gets a SHA-256 of your customer’s ID, never the ID, a name or an email address. Set COMMISH_PASSES_KEY on your host too, with the same value, and deploy before you send a pass. Rerun the same command to go on where it stopped: it lists what is still yours to do. The key is never printed.",
  progressEvents: [
    "plan",
    "authorization_required",
    "approved",
    "installing",
    "change",
    "step_added",
    "edit_needed",
  ],
  statuses: ["plan", "added"],
  exitCodes: {
    0: "plan_or_added",
    1: "error",
    2: "resumable_action_needed",
    130: "interrupted",
  },
});

const badName = "A name needs 1 to 60 characters.";
const guidance = {
  ...sharedGuidance,
  invalid_saved_key:
    "COMMISH_PASSES_KEY in .env.local isn’t a key from this command. Remove that line, then run this again.",
  project_not_found: "There’s no package.json here. Run this in your app’s folder.",
  invalid_package_json: "This folder’s package.json can’t be read.",
  unsupported_framework:
    "This adds files to Next.js apps. For any other app, run “npx commish@latest add passes --key-only” to get its key.",
  unsupported_next_version: ({ version }) =>
    `This needs Next.js 15.1 or later. This project has ${version}.`,
  app_router_missing: "This project has no app folder. This needs the Next.js App Router.",
  root_layout_missing:
    "This needs one root layout, in app/layout or in a single route group. This project has none, or several.",
  base_path_unsupported: ({ file }) =>
    `${file} sets a basePath, and the button on a pass opens your website without one.`,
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
  env_value_shadowed: ({ name, file }) =>
    `${file.replace(/^y/, "Y")} sets another ${name}, and your app would use that one. Take it out there, then run this again.`,
  env_value_conflict: ({ name, file }) =>
    `${file} already has another ${name}. Remove that line, then run this again.`,
  invalid_name: badName,
  invalid_request: badName,
  invalid_package: "--package needs the path of a .tgz file.",
  install_failed: ({ run }) =>
    `@commish/sdk couldn’t be added. Run “${run}” to see why, then run this again.`,
  invalid_setup_progress:
    ".commish/passes/.env.setup.local can’t be read. Delete it, then run this again.",
  invalid_arguments: "See “commish add passes --help”.",
};

/** What only the developer can do when this command doesn't know the project. */
const ownCheck = {
  step: "check",
  instruction:
    "Someone arrives on your website with ?pass= in the address. Once they are signed in, exchange it on your server, and give them what it says. Without JavaScript, send the same request yourself: see “Let your app check the pass” in the README of @commish/sdk.",
  snippet:
    'import { passes } from "@commish/sdk/passes";\n\nconst pass = await passes.redeem(params.pass, user.id);\nif (pass) await givePlan(user, pass);',
};

/** Asks for this project's key once, however often it is run, and waits for the answer. */
async function connect(root, options) {
  const { server, projectName, signal, fetcher } = options;
  const saved = passKeys.savedKey(root);
  passKeys.checkValues(root, server, defaultServer);
  let state = passKeys.readState(root);
  let client;
  /** `replaces` is a saved key that Commish doesn't accept. It stays until the new one works. */
  const start = (replaces) => {
    // Without one, another run may be writing its own just now. Then both go on with that.
    if (state) passKeys.clearState(root);
    state = passKeys.startState(root, { projectName, server, ...(replaces ? { replaces } : {}) });
    client = referralsClient(server, state.key, { fetcher, signal });
  };
  // Another server, or a key put in place by hand, starts from what is there now.
  const goesOn =
    state?.server === server && (!saved || [state.key, state.replaces].includes(saved));
  if (goesOn) client = referralsClient(server, state.key, { fetcher, signal });
  else start();

  /** “none” is a key that nobody was asked about yet, or that was revoked since. */
  const read = async () => {
    try {
      const answer = await client("GET", "/api/cli/passes/app");
      if (!["waiting", "denied", "connected"].includes(answer?.status)) fail("invalid_response");
      if (answer.status === "connected" && typeof answer.business !== "string")
        fail("invalid_response");
      return answer;
    } catch (error) {
      if (error.message === "invalid_pass_key") return { status: "none" };
      throw error;
    }
  };
  const ask = () => client("POST", "/api/cli/passes/app", { project: state.projectName });
  let app = await read();
  if (app.status === "connected") return { state, app };
  // Refused before, or it goes by another name now: another key asks.
  const renamed = options.name !== undefined && projectName !== state.projectName;
  if (app.status === "denied" || renamed) start(saved);
  const asked = await ask().catch((error) => {
    // It was asked under another name before. Nobody allowed it, so another key can ask.
    if (error.message !== "request_conflict") throw error;
    start(saved);
    return ask();
  });
  const { id, url, code, expiresAt } = requestOf(asked, server);
  const request = { requestId: id, pairingCode: code, expiresAt, status: "pending" };
  await waitForAnswer(request, url, {
    ...options,
    read: async () => {
      app = await read();
      return app.status === "waiting" ? request : app;
    },
  });
  if (app.status === "denied") {
    passKeys.clearState(root);
    fail("setup_denied");
  }
  if (app.status !== "connected") fail("setup_expired");
  return { state, app };
}

function save(root, state) {
  passKeys.saveKey(root, state, defaultServer);
  // The key it replaced can stand in another file too, and your app would read it there first.
  passKeys.checkValues(root, state.server, defaultServer);
}

const publicStep = ({ id, title, file, missing }) => ({
  step: id,
  title,
  file,
  ...(missing.length ? { byHand: missing } : {}),
});
/** Only the key, for a project that this command can't read. */
async function addKey(root, options, { notify, ...tools }, until) {
  let manifest = {};
  try {
    manifest = JSON.parse(readSetupFile(root, "package.json", { profile: "configuration" }));
  } catch {
    // Not every app has one. Its folder has a name too.
  }
  checkIgnored(root);
  checkPaths(root, [".env.local", ".commish/passes"]);
  const projectName = nameOf(options.name, null, { name: manifest?.name ?? basename(root) });
  const steps = [{ step: "key", title: "Your app’s key", file: ".env.local" }];
  notify({ status: "plan", projectName, found: [], steps });
  if (options.plan)
    return {
      version: 1,
      status: "plan",
      mutations: false,
      projectName,
      found: [],
      steps: [...steps, { step: "check", byHand: [ownCheck] }],
      installs: null,
      newFiles: [],
      changes: [],
      edits: [],
    };
  const { state, app } = await connect(root, { ...options, ...tools, notify, until, projectName });
  notify({ status: "approved", business: app.business });
  save(root, state);
  notify({ status: "step_added", ...steps[0] });
  notify({ status: "edit_needed", ...ownCheck });
  return added(state, app, [ownCheck]);
}
const added = (state, app, byHand) => ({
  version: 1,
  status: "added",
  projectName: state.projectName,
  business: app.business,
  website: typeof app.website === "string" ? app.website : null,
  byHand,
  // The same key everywhere: there is no Test and Live for passes.
  environment: ["COMMISH_PASSES_KEY"],
});
export async function addPasses(root, options, tools) {
  const { notify } = tools;
  const until = Date.now() + options.waitSeconds * 1000;
  if (options.keyOnly) return addKey(root, options, tools, until);
  const read = () => planPasses(readProject(root, { name: options.name }));
  const project = readProject(root, { name: options.name });
  const plan = planPasses(project);
  const steps = plan.steps.map(publicStep);
  const found = foundIn(project).filter((name) => name !== "Stripe");
  notify({ status: "plan", projectName: plan.appName, found, steps });
  if (options.plan) {
    const edits = plan.steps.flatMap((step) => step.edits);
    return {
      version: 1,
      status: "plan",
      mutations: false,
      projectName: plan.appName,
      found,
      steps,
      installs: hasSdk(root, "passes") && !options.named ? null : "@commish/sdk",
      newFiles: plan.files.filter((file) => !file.exists).map(({ path }) => path),
      changes: edits.map(plainChange).map(({ path, lines }) => ({ path, lines })),
      edits,
    };
  }
  const { state, app } = await connect(root, {
    ...options,
    ...tools,
    until,
    projectName: plan.appName,
  });
  notify({ status: "approved", business: app.business });
  save(root, state);
  await install(root, project.manager, { ...options, part: "passes" }, tools);
  const now = writeChanges(root, read, notify);
  for (const step of now.steps)
    if (!step.missing.length) notify({ status: "step_added", ...publicStep(step) });
  const byHand = now.steps.flatMap((step) =>
    step.missing.map((todo) => ({ step: step.id, ...todo })),
  );
  for (const todo of byHand) notify({ status: "edit_needed", ...todo });
  return added(state, app, byHand);
}

const order = ["key", "arrival", "customer", "gift", "check"];
const byYou = (look, { step, instruction, snippet }) => [
  "",
  ...item(look, order.indexOf(step), "!", "One change is yours to make"),
  ...wrap(instruction, look, "    "),
  "",
  ...snippet.split("\n").map((line) => `      ${line}`.trimEnd()),
];
/** The events, for a person. */
function terminalText(look, { interactive }) {
  const say = {
    plan: ({ found, steps }) => [
      look.bold("Commish passes"),
      "",
      `${found.length ? `Found ${found.join(" and ")}. ` : ""}This will add:`,
      ...steps.flatMap((step, i) =>
        item(look, i, look.terminal ? "●" : "-", step.title, step.file),
      ),
    ],
    authorization_required: ({ approvalUrl, pairingCode }) => [
      "",
      ...wrap(
        "Nothing in your code has changed yet. Someone has to allow this app in Commish first.",
        look,
      ),
      "",
      interactive ? "Press Enter to open this page:" : "Open this page:",
      `  ${look.bold(approvalUrl)}`,
      `It should show ${look.bold(pairingCode)}. Waiting for you there…`,
    ],
    approved: ({ business }) => ["", `Connected to ${business}.`, ""],
    installing: ({ run }) => [`  ${look.dim(`Running ${run}`)}`],
    change: ({ edit }) => [
      "",
      ...change(look, edit.path, changedLines(edit.before, edit.after)),
      "",
    ],
    step_added: ({ step, title, file }) => item(look, order.indexOf(step), "✓", title, file),
    edit_needed: (todo) => byYou(look, todo),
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
  const { byHand, website } = result;
  const left = [
    ...(byHand.length ? [`Make the ${byHand.length > 1 ? "changes" : "change"} above.`] : []),
    "Set COMMISH_PASSES_KEY on your host, with the value from .env.local.",
    "Deploy your app.",
  ];
  return [
    "",
    look.bold("Before you send the first pass:"),
    ...left.map((line, i) => `  ${i + 1}. ${line}`),
    "",
    ...(website
      ? wrap(
          `The button on your passes opens ${new URL(website).host}. If this app runs somewhere else, change the website under Passes in Settings.`,
          look,
        )
      : []),
    ...wrap("Then make one for yourself, to see it work:", look),
    `  ${look.bold('npx commish@latest pass "Your Name" --app')}`,
  ];
}

function optionsFrom(args) {
  const { values, positionals } = argumentsFor(
    args,
    ["name", "api-url", "wait", "package"],
    ["help", "json", "plan", "key-only", "no-open", "non-interactive"],
  );
  if (values.help) return { help: true };
  if (positionals.join() !== "passes") fail("invalid_arguments");
  return {
    waitSeconds: secondsFrom(values.wait),
    name: values.name,
    plan: values.plan === true,
    keyOnly: values["key-only"] === true,
    noOpen: values["no-open"] === true,
    nonInteractive: values["non-interactive"] === true,
    server: serverFrom(values["api-url"] ?? defaultServer),
    ...packageFrom(values.package, manifest.version),
  };
}

/** The command as the terminal runs it. Tests give it other tools and streams. */
export const runAddPassesCommand = (args, io) =>
  runReferralsCommand(
    args,
    {
      help: addPassesHelp,
      optionsFrom,
      run: addPasses,
      eventText: terminalText,
      resultText,
      guidance,
    },
    io,
  );
