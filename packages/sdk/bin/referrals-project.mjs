import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
import { CliError } from "./cli-http.mjs";
import {
  callsTo,
  editBetterAuth,
  editCheckout,
  editLayout,
  editSettingsPage,
  editSupabaseRoute,
  editWebhook,
  readsStripeEvents,
  rendersForOnePerson,
  signsInWithSupabase,
  startsSubscriptions,
  unwrap,
  uses,
  webhookSecretName,
} from "./referrals-edits.mjs";
import { outsideApp, reachedFiles } from "./referrals-imports.mjs";
import { findAll, projectParser } from "./referrals-source.mjs";
import { fillInMarker, referralFiles, referralMarker } from "./referrals-templates.mjs";
import { readSetupFile } from "./setup-files.mjs";

const stop = (code, detail) => {
  throw new CliError(code, detail);
};
const sourceName = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const skipped = new Set(["dist", "build", "out", "coverage", "public", "vendor"]);
const isDirectory = (path) => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};
/** Every file under a folder, as `folder/…`. Links are never followed. */
function filesUnder(root, folder) {
  const found = [];
  const waiting = [folder];
  while (waiting.length) {
    const current = waiting.shift();
    let entries;
    try {
      entries = readdirSync(join(root, current), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = current ? `${current}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const built = entry.name === "node_modules" || (!current && skipped.has(entry.name));
        if (!built && !entry.name.startsWith(".")) waiting.push(path);
      } else if (entry.isFile()) found.push(path);
      if (found.length > 20_000) stop("project_too_large");
    }
  }
  return found;
}

// Checks read a project again every few seconds. Only what changed is parsed again.
const programs = new Map();
function parsed(path, code, parse) {
  const known = programs.get(path);
  if (known?.code === code) return known.program;
  const program = parse();
  programs.set(path, { code, program });
  return program;
}

const lockfiles = {
  "pnpm-lock.yaml": "pnpm",
  "package-lock.json": "npm",
  "yarn.lock": "yarn",
  "bun.lock": "bun",
  "bun.lockb": "bun",
};
/** The nearest lockfile decides, since a monorepo keeps it further up. */
function packageManager(root, manifest) {
  const declared = /^(pnpm|npm|yarn|bun)@/.exec(manifest.packageManager ?? "")?.[1];
  if (declared) return declared;
  for (let folder = root; ; folder = dirname(folder)) {
    const found = Object.keys(lockfiles).find((name) => existsSync(join(folder, name)));
    if (found) return lockfiles[found];
    if (existsSync(join(folder, ".git")) || dirname(folder) === folder) return "npm";
  }
}
/** Next.js reads these in this order; the first file with a name wins. */
export const environmentFiles = [
  ".env.development.local",
  ".env.local",
  ".env.development",
  ".env",
];
/** All the files Next.js reads for any environment. A Live key can be in each of them. */
const everyEnvironmentFile = [
  ...environmentFiles,
  ".env.production.local",
  ".env.production",
  ".env.test.local",
  ".env.test",
];
export function parseEnvironment(text) {
  const values = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const quoted = /^(["'])(.*?)\1/.exec(match[2]);
    values.set(match[1], quoted ? quoted[2] : match[2].replace(/(?:^|\s+)#.*$/, ""));
  }
  return values;
}
/** Every value in every environment file, whichever of them wins. Links are followed, as Next.js does. */
export function everyValue(root, files = everyEnvironmentFile) {
  return files.flatMap((file) => {
    let text;
    try {
      const path = join(root, file);
      if (!statSync(path).isFile() || statSync(path).size > 1_048_576) return [];
      text = readFileSync(path, "utf8");
    } catch {
      return []; // Not there, or nothing the app could read either.
    }
    return [...parseEnvironment(text)].map(([name, value]) => ({ name, value, file }));
  });
}
export function readEnvironment(root) {
  const values = new Map();
  for (const { name, value, file } of everyValue(root, environmentFiles))
    if (!values.has(name)) values.set(name, { value, file });
  return values;
}

/** The address of a page or route file, or null when it has a part only Next.js can fill. */
export function addressOf(path, app) {
  const parts = posix.dirname(path.slice(app.length + 1)).split("/");
  const shown = parts.filter((part) => part !== "." && !/^\(.*\)$|^\[\[\.\.\..*\]\]$/.test(part));
  return shown.some((part) => /^[[@_]/.test(part)) ? null : `/${shown.join("/")}`;
}
/** The parts of an address a file answers, in the app folder or the older pages folder. */
function partsOf(path, appRoot) {
  const app = path.startsWith(`${appRoot}/`)
    ? /^(.*\/)(?:page\.(?:[jt]sx?|mdx?)|route\.[jt]s)$/.exec(path.slice(appRoot.length))?.[1]
    : undefined;
  const pages = /^(?:src\/)?pages((?:\/[^/]+)*?)(?:\/index)?\.(?:[jt]sx?|mdx?)$/.exec(path)?.[1];
  const address = app ?? (pages === undefined || pages.startsWith("/_") ? null : pages);
  if (address === null) return null;
  return address.split("/").filter((part) => part && !/^\(.*\)$|^@/.test(part));
}
const isOptional = (part) => /^\[\[\.\.\./.test(part ?? "");
/**
 * Files of the app that already answer an address this would add, wherever Next.js lets
 * them stand: another route group, a parameter with another name, or the pages folder.
 */
function filesInTheWay(project, own) {
  const taken = new Set(own.map((path) => partsOf(path, project.appRoot)?.join("/")));
  const links = [...taken].some((address) => address?.startsWith("i/"));
  return project.paths.filter((path) => {
    const parts = own.includes(path) ? null : partsOf(path, project.appRoot);
    if (!parts?.length) return false;
    // Next.js allows one name for a parameter in one place, and “/i/[...all]” takes our links.
    if (links && parts[0] === "i" && parts[1]?.startsWith("[") && parts[1] !== "[code]")
      return true;
    return (
      taken.has(parts.join("/")) ||
      (isOptional(parts.at(-1)) && taken.has(parts.slice(0, -1).join("/")))
    );
  });
}
/** The first part of a path that is a link, or a file where a folder has to be. */
function obstacle(root, path) {
  const parts = path.split("/");
  for (const [i] of parts.entries()) {
    const here = parts.slice(0, i + 1).join("/");
    let entry;
    try {
      entry = lstatSync(join(root, here));
    } catch {
      return null;
    }
    if (entry.isSymbolicLink()) return { link: here };
    if (i < parts.length - 1 && !entry.isDirectory()) return { file: here };
  }
  return null;
}
const signUpPaths = [
  "/sign-up",
  "/signup",
  "/register",
  "/auth/sign-up",
  "/auth/signup",
  "/auth/register",
  "/create-account",
  "/join",
  "/sign-in",
  "/signin",
  "/login",
  "/auth/sign-in",
  "/auth/login",
];
const literal = (node) => (node?.type === "StringLiteral" ? node.value.trim() : "");
function titleOf(program) {
  for (const { node } of findAll(program, (item) => item.type === "VariableDeclarator")) {
    if (node.id.name !== "metadata") continue;
    const object = node.init?.expression ?? node.init;
    const title = object?.properties?.find((item) => item.key?.name === "title")?.value;
    const shown = title?.properties
      ? title.properties.find((item) => item.key?.name === "default")?.value
      : title;
    return literal(shown);
  }
  return "";
}
export function nameOf(given, layout, manifest) {
  const tidy = (value) => value.replace(/\s+/g, " ").trim();
  if (given !== undefined) {
    const name = tidy(given);
    if (!name || name.length > 60 || /[\p{Cc}\p{Cs}]/u.test(name)) stop("invalid_name");
    return name;
  }
  // “Driftnote | Notes that last” is the name and a tagline.
  const title = layout ? tidy(titleOf(layout).split(/\s+[|–—·-]\s+|:\s/)[0]) : "";
  if (title && title.length <= 60 && !/^create next app$|[\p{Cc}\p{Cs}]/iu.test(title))
    return title;
  const own = tidy(
    String(manifest.name ?? "")
      .split("/")
      .at(-1)
      .replace(/[^A-Za-z0-9]+/g, " "),
  ).slice(0, 60);
  return own ? own[0].toUpperCase() + own.slice(1) : "Your app";
}

const git = (root, args) =>
  spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    timeout: 5000,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
    },
  });
/** The key goes in .env.local, so Git must already leave that file out. */
export function checkIgnored(root) {
  const inside = git(root, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") return;
  const tracked = git(root, ["ls-files", "--cached", "--", ".env.local"]);
  if (tracked.status !== 0 || tracked.stdout) stop("env_file_tracked");
  if (git(root, ["check-ignore", "--quiet", "--no-index", ".env.local"]).status !== 0)
    stop("env_file_not_ignored");
}

/**
 * Everything the command needs to know about a project, from its own files. It runs
 * nothing of the project's but the parser in its Next.js, and changes nothing.
 */
export function readProject(root, { name } = {}) {
  let manifest;
  try {
    manifest = JSON.parse(readSetupFile(root, "package.json", { profile: "configuration" }));
  } catch (error) {
    stop(error.message === "setup_file_missing" ? "project_not_found" : "invalid_package_json");
  }
  const dependencies = { ...manifest?.devDependencies, ...manifest?.dependencies };
  if (!dependencies.next) stop("unsupported_framework");
  const manager = packageManager(root, manifest);
  let version;
  try {
    version = createRequire(join(root, "package.json"))("next/package.json").version;
  } catch {
    stop("dependencies_missing", { run: `${manager} install` });
  }
  // From 15.1 on, work can go on after a response.
  const [major, minor] = version.split(".").map(Number);
  if (major < 15 || (major === 15 && minor < 1)) stop("unsupported_next_version", { version });
  const appRoot = ["app", "src/app"].find((path) => isDirectory(join(root, path)));
  if (!appRoot) stop("app_router_missing");
  let parse;
  try {
    parse = projectParser(root);
  } catch {
    stop("dependencies_missing", { run: `${manager} install` });
  }

  const paths = filesUnder(root, "");
  const outside = outsideApp(paths);
  const sources = new Map();
  /** A source file and its program, or null when it can't be read. */
  const source = (path) => {
    if (!sources.has(path)) {
      let file = null;
      try {
        const code = readSetupFile(root, path, { profile: "configuration" });
        const program = parsed(join(root, path), code, () => parse(code, path));
        if (program) file = { path, code, program, ours: ownFile.test(code.slice(0, 300)) };
      } catch {
        // Unreadable, too large or not text: treated as code we don't recognise.
      }
      sources.set(path, file);
    }
    return sources.get(path);
  };
  const containing = (words) =>
    paths
      .filter((path) => sourceName.test(path) && !outside(path))
      .filter((path) => {
        try {
          return words.test(readSetupFile(root, path, { profile: "configuration" }));
        } catch {
          return false;
        }
      })
      .map(source)
      .filter((file) => file && !file.ours);

  for (const path of paths.filter((item) => /^next\.config\.[cm]?[jt]s$/.test(item))) {
    const config = source(path);
    const base = config
      ? findAll(
          config.program,
          (node) =>
            node.type === "ObjectProperty" && (node.key.name ?? node.key.value) === "basePath",
        )
      : [];
    if (base.some(({ node }) => node.value.value !== ""))
      stop("base_path_unsupported", { file: path });
  }

  // The invitation needs a page inside the app's own layout.
  const layouts = paths.filter((path) =>
    new RegExp(`^${appRoot}/(?:\\([^/]+\\)/)?layout\\.[jt]sx?$`).test(path),
  );
  const top = layouts.filter((path) => posix.dirname(path) === appRoot);
  const [layoutPath] = top.length ? top : layouts;
  if ((top.length || layouts.length) !== 1) stop("root_layout_missing");
  const app = posix.dirname(layoutPath);
  const layout = source(layoutPath);
  if (!layout) stop("root_layout_missing");
  const code = appRoot.startsWith("src/") ? "src/" : "";
  const typescript = paths.includes("tsconfig.json");
  const extension = typescript ? "ts" : "js";

  const signUps = new Map(
    paths
      .filter((path) => path.startsWith(`${appRoot}/`) && /\/page\.[jt]sx?$/.test(path))
      .map((path) => [addressOf(path, appRoot), path]),
  );
  const signUpPath = signUpPaths.find((path) => signUps.has(path)) ?? "/";

  const readText = (path) => {
    try {
      return readSetupFile(root, path, { profile: "configuration" });
    } catch {
      return null;
    }
  };
  const reached = reachedFiles({ paths, manifest, appRoot, source, readText, parse });
  /** Files the app runs that say one of these words. Only these are ever edited. */
  const running = (words) => containing(words).filter(({ path }) => reached.has(path));
  const auth = readAuth({ dependencies, running, code, paths, environment: readEnvironment(root) });
  const css = paths
    .filter((path) => path.endsWith(".css") && !path.includes(".module."))
    .some((path) => {
      try {
        return /--(?:card|background|primary):\s*[\d.]+(?:deg)?\s+[\d.]+%\s+[\d.]+%/.test(
          readSetupFile(root, path, { profile: "configuration" }),
        );
      } catch {
        return false;
      }
    });
  const project = {
    root,
    manifest,
    manager,
    parse,
    paths,
    source,
    containing,
    running,
    app,
    appRoot,
    code,
    typescript,
    layout,
    auth,
    signUpPath,
    lib: `${code}lib/referrals.${extension}`,
    components: `${code}components/referrals`,
    extension,
    appName: nameOf(name, layout.program, manifest),
    colours: css ? "numbers" : "values",
    stripe: Boolean(dependencies.stripe),
  };
  checkIgnored(root);
  return project;
}

/** What either “commish add” wrote, which is never taken for the project's own code. */
const ownFile = /Added by “commish add (?:referrals|passes)”/;
const supabaseKeys = ["SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SERVICE_KEY"];
/** The names of the settings that let a Supabase app look someone up, if it has them. */
function supabaseAdmin(dependencies, environment) {
  const saved = (names) => names.find((name) => environment.get(name)?.value);
  const url = saved(["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_URL"]);
  const key = saved(supabaseKeys);
  return dependencies["@supabase/supabase-js"] && url && key ? { url, key } : null;
}
function readAuth({ dependencies, running, code, paths, environment }) {
  if (dependencies["@clerk/nextjs"]) return { kind: "clerk", name: "Clerk" };
  if (dependencies["better-auth"]) {
    const files = running(/\bbetterAuth\b/).filter(({ program }) =>
      findAll(
        program,
        (node, parents) =>
          node.type === "VariableDeclarator" &&
          node.id.name === "auth" &&
          parents.at(-2)?.type === "ExportNamedDeclaration",
      ).some(({ node }) => findAll(node, (item) => item.callee?.name === "betterAuth").length),
    );
    if (files.length === 1)
      return { kind: "better-auth", name: "Better Auth", path: files[0].path };
  }
  if (dependencies["@supabase/ssr"]) {
    const path = ["lib", "utils"]
      .flatMap((folder) => ["ts", "js"].map((end) => `${code}${folder}/supabase/server.${end}`))
      .find((item) => paths.includes(item));
    if (path)
      return {
        kind: "supabase",
        name: "Supabase",
        path,
        admin: supabaseAdmin(dependencies, environment),
      };
  }
  return null;
}

// What to do by hand, where the code isn't one we know. The same words serve a
// person in the terminal and a coding agent reading JSON.
const importOf = (project, name) =>
  `import { ${name} } from "…/${project.lib.replace(/\.[jt]s$/, "")}";`;
/** What createReferrals needs for a reward, and what each part does. */
const optionsFor = {
  findPerson:
    "It’s a function that gets your own ID for someone and returns { customerId } or { email }, as Stripe knows them. It runs in your webhook, where nobody is signed in.",
  giveReward:
    "It’s a function that gets { giftId, personId, kind, amount, unitName }, adds that to the person’s account and returns true. It can be called twice for one giftId, so save that ID in the same step.",
  rewardGiven: "It’s a function that gets a giftId and returns whether giveReward saved it before.",
};
/** What an app calls with its Stripe client, and what can't happen without one. */
const needsClient = {
  referralPayment: {
    without: "customers who bring friends can’t get their reward",
    snippet: "referralPayment(event, stripe);",
  },
  withReferral: {
    without: "a friend gets nothing off at Checkout",
    snippet: "await withReferral(fields, stripe);",
  },
};
const byHand = {
  person: (project) => ({
    file: project.lib,
    instruction: `In ${project.lib}, make signedInPerson() return the customer who is signed in, then delete the “${fillInMarker}” line.`,
    snippet: "return { id: user.id, name: user.name, createdAt: user.createdAt };",
  }),
  stripe: (project) => ({
    file: project.lib,
    instruction: `In ${project.lib}, make personInStripe() return the Stripe customer ID or the email address of the person with that ID, then delete the “${fillInMarker}” line. It runs in your webhook, where nobody is signed in. Without it, customers who bring friends can’t get their reward.${project.auth?.kind === "supabase" ? " Supabase needs your project’s secret key for this." : ""}`,
    snippet: "const user = await db.users.find(_id);\nreturn user && { email: user.email };",
  }),
  reward: (project) => ({
    file: project.lib,
    instruction: `In ${project.lib}, make giveReward() add the reward to that person’s account, then delete the “${fillInMarker}” line. It can be called twice for one giftId, so save that ID in the same step and add nothing when it’s already there.`,
    snippet:
      "const { giftId, personId, amount } = _gift;\nawait db.rewards.addOnce({ giftId, personId, amount });\nreturn true;",
  }),
  given: (project) => ({
    file: project.lib,
    instruction: `In ${project.lib}, make rewardGiven() answer whether giveReward() saved that giftId before, then delete the “${fillInMarker}” line. Then a payment refunded later can’t make a reward that was given look as if it wasn’t.`,
    snippet: "return (await db.rewards.find(_giftId)) !== null;",
  }),
  option: (project, option) => ({
    file: project.lib,
    instruction: `In ${project.lib}, pass ${option} to createReferrals(). Write it inside the call itself: in a variable or behind “...” it isn’t found. ${optionsFor[option]}`,
    snippet: `export const referrals = createReferrals({ ${option}: …, … });`,
  }),
  finish: (project) => ({
    file: project.lib,
    instruction: `In ${project.lib}, do what each “${fillInMarker}” line says, then delete that line.`,
    snippet: `// ${fillInMarker}`,
  }),
  client: (file, name) => ({
    file,
    instruction: `In ${file}, pass your Stripe client to ${name} as its second argument. Without it, ${needsClient[name].without}.`,
    snippet: needsClient[name].snippet,
  }),
  joined: (project, file) => ({
    file,
    instruction: `${file ? `In ${file}, right` : "Right"} after a new customer’s account is created, call friendJoined with that customer, in the same request.`,
    snippet: `${importOf(project, "friendJoined")}\n\nawait friendJoined({ id: user.id, createdAt: user.createdAt });`,
  }),
  layout: (project) => ({
    file: project.layout.path,
    instruction: `In ${project.layout.path}, add <ReferralJoin /> inside <ClerkProvider>, after what it holds now. If your <ClerkProvider> is in another file, add it there.`,
    snippet: `import { ReferralJoin } from "…/${project.components}/referral-join";\n\n<ReferralJoin />`,
  }),
  webhook: (project, file) => ({
    file,
    instruction: `${file ? `In ${file}` : "In your Stripe webhook"}, right after the event’s signature is checked, call referralPayment with the event and your Stripe client. The events it uses most are invoice.paid, charge.refunded and charge.dispute.closed.`,
    snippet: `${importOf(project, "referralPayment")}\n\nreferralPayment(event, stripe);`,
  }),
  checkout: (project, file, why) => ({
    file,
    instruction: `${file ? `In ${file}` : "Where a subscription’s Checkout Session is created"}, wrap the fields in withReferral.${why ? ` ${why}` : ""}`,
    snippet: `${importOf(project, "withReferral")}\n\nstripe.checkout.sessions.create(await withReferral({ mode: "subscription", … }, stripe));`,
  }),
};

/** One kind of place in the app: the files that need a line, and how each stands. */
function visitFiles(project, files, edit, instruction, result) {
  for (const file of files) {
    const answer = edit({ ...file, parse: project.parse, ...project.targets });
    if (answer.status === "changed")
      result.edits.push({ path: file.path, before: file.code, after: answer.code });
    else if (answer.status === "unrecognized")
      result.missing.push(instruction(project, file.path, answer.why));
  }
}
/**
 * A file of the developer's that uses this already, so an instruction counts as followed
 * wherever they chose to. Our own route calls friendJoined too, and proves nothing.
 */
const placed = (project, name, files = project.running) =>
  files(new RegExp(`\\b${name}\\b`)).find(
    ({ path, program }) => path !== project.joinRoute && uses(program, name),
  );
const anywhere = (project, name) => placed(project, name, project.containing) !== undefined;

/** Stops where one of these is a link, or a file where a folder has to be. */
export function checkPaths(root, paths) {
  for (const path of paths) {
    const found = obstacle(root, path);
    if (found?.link) stop("linked_path", { path: found.link });
    if (found?.file) stop("file_conflict", { files: [found.file] });
  }
}
/** The files with whether each is there. Stops where one can't be written, or isn't ours. */
export function checkedFiles(project, files, marker) {
  const { root, paths } = project;
  checkPaths(root, [".env.local", ".commish", ...files.map((file) => file.path)]);
  const others = filesInTheWay(
    project,
    files.map(({ path }) => path),
  );
  const conflicts = files.filter(({ path }) => {
    if (!paths.includes(path)) return existsSync(join(root, path));
    try {
      return !readSetupFile(root, path).slice(0, 300).includes(marker);
    } catch {
      return true;
    }
  });
  if (others.length || conflicts.length)
    stop("file_conflict", { files: [...others, ...conflicts.map(({ path }) => path)] });
  return files.map((file) => ({ ...file, exists: paths.includes(file.path) }));
}

/**
 * The five things that get added, each with its files, edits to code that exists,
 * and what only the developer can do. Reading it again after a change answers what
 * is left, so the command can be run any number of times. `reward` is the kind the
 * business chose, once that is known: some need a function of the developer's.
 */
export function planReferrals(project, reward = null) {
  const { app, auth, components, extension, lib } = project;
  project.joinRoute = `${app}/i/[code]/join/route.${extension}`;
  project.targets = { lib, component: `${components}/referral-join` };
  const step = (id, title, file) => ({ id, title, file, edits: [], missing: [] });

  const settings = settingsPage(project);
  const ownPage = !settings;
  const files = checkedFiles(
    project,
    referralFiles({ ...project, ownPage }, project.parse),
    referralMarker,
  );

  const keys = step("keys", "Test keys", ".env.local");
  const widget = step(
    "widget",
    ownPage ? "The widget, on its own page" : "The widget, in Settings",
    settings?.path ?? files.at(-1).path,
  );
  if (settings?.edit) widget.edits.push(settings.edit);
  if (!auth && ourFile(project).marked.has("signedInPerson"))
    widget.missing.push(byHand.person(project));

  const links = step("links", "A link for every customer", `${app}/i/[code]/page.${extension}x`);

  const signups = step("signups", "Sign-ups, so friends are counted", lib);
  if (auth?.kind === "better-auth") {
    const done = placed(project, "friendJoined");
    signups.file = done?.path ?? auth.path;
    if (!done)
      visitFiles(project, [project.source(auth.path)], editBetterAuth, byHand.joined, signups);
  } else if (auth?.kind === "clerk") {
    const done = placed(project, "ReferralJoin");
    signups.file = done?.path ?? project.layout.path;
    if (!done) visitFiles(project, [project.layout], editLayout, byHand.layout, signups);
  } else {
    const routes =
      auth?.kind === "supabase"
        ? project
            .running(/exchangeCodeForSession|verifyOtp/)
            .filter(
              ({ path, program }) => /\/route\.[jt]s$/.test(path) && signsInWithSupabase(program),
            )
        : [];
    if (routes.length) {
      signups.file = routes[0].path;
      visitFiles(project, routes, editSupabaseRoute, byHand.joined, signups);
    } else if (!anywhere(project, "friendJoined"))
      signups.missing.push(byHand.joined(project, null));
  }

  const payments = step("payments", "Payments, so rewards arrive", null);
  const hooks = project
    .running(/constructEvent/)
    .filter(
      ({ path, program }) => path.startsWith(`${project.appRoot}/`) && readsStripeEvents(program),
    );
  if (hooks.length === 1) {
    payments.file = hooks[0].path;
    payments.address = addressOf(hooks[0].path, project.appRoot);
    payments.secretName = webhookSecretName(hooks[0].program);
    // Its handling can be in a file of its own, and so can the call.
    if (!placed(project, "referralPayment"))
      visitFiles(project, hooks, editWebhook, byHand.webhook, payments);
  } else {
    const own = hooks.find(({ program }) => uses(program, "referralPayment"));
    payments.file = own?.path ?? null;
    if (!own && !anywhere(project, "referralPayment"))
      payments.missing.push(byHand.webhook(project, null));
  }
  const checkouts = project
    .running(/sessions/)
    .filter(({ program }) => startsSubscriptions(program));
  if (checkouts.length) visitFiles(project, checkouts, editCheckout, byHand.checkout, payments);
  else if (!anywhere(project, "withReferral"))
    payments.missing.push(byHand.checkout(project, null));
  // Without the client nothing can be given in Stripe, or checked there.
  for (const [name, edited] of [
    ["referralPayment", hooks.length === 1],
    ["withReferral", checkouts.length > 0],
  ]) {
    const file = withoutClient(project, name, edited);
    if (file) payments.missing.push(byHand.client(file, name));
  }
  if (reward) payments.missing.push(...leftForReward(project, reward));

  return {
    appName: project.appName,
    ownPage,
    files,
    steps: [keys, widget, links, signups, payments],
  };
}
/** A call whose second argument is missing, or is nothing. A spread could hold anything. */
function lacksClient({ node }) {
  if (node.arguments.some(({ type }) => type === "SpreadElement")) return false;
  const client = unwrap(node.arguments[1]);
  return (
    !client ||
    client.type === "NullLiteral" ||
    (client.type === "Identifier" && client.name === "undefined") ||
    (client.type === "UnaryExpression" && client.operator === "void")
  );
}
/**
 * The first file that calls this without a Stripe client. A file the app doesn't run, such
 * as a worker's, only matters when no file it runs has the call, or gets it as an edit.
 */
function withoutClient(project, name, edited) {
  const words = new RegExp(`\\b${name}\\b`);
  const calls = ({ program }) => callsTo(program, name);
  const run = project.running(words).filter((file) => calls(file).length);
  const files = run.length || edited ? run : project.containing(words);
  return files.find((file) => calls(file).some(lacksClient))?.path;
}
/** What only a person can write for each kind of reward, and where createReferrals gets it. */
const written = {
  personInStripe: { option: "findPerson", instruction: byHand.stripe },
  giveReward: { option: "giveReward", instruction: byHand.reward },
  rewardGiven: { option: "rewardGiven", instruction: byHand.given },
};
function leftForReward(project, reward) {
  const needed =
    reward === "months" || reward === "dollars"
      ? ["personInStripe"]
      : ["giveReward", "rewardGiven"];
  const { options, marked } = ourFile(project);
  const missing = [];
  for (const name of needed) {
    const { option, instruction } = written[name];
    if (marked.has(name)) missing.push(instruction(project));
    if (!options.has(option)) missing.push(byHand.option(project, option));
  }
  // A mark where this kind of reward has nothing to do can stay. Any other is work left.
  const known = [...Object.keys(written), "signedInPerson"];
  if ([...marked].some((name) => !known.includes(name))) missing.push(byHand.finish(project));
  return missing;
}
/** What our file passes to createReferrals, and the top-level names still marked to fill in. */
function ourFile(project) {
  const file = project.paths.includes(project.lib) ? project.source(project.lib) : null;
  // Not there yet. Then every function counts as still to be written.
  if (!file)
    return {
      options: new Set(Object.values(written).map(({ option }) => option)),
      marked: new Set([...Object.keys(written), "signedInPerson"]),
    };
  const options = new Set(
    callsTo(file.program, "createReferrals")
      .flatMap(({ node }) => unwrap(node.arguments[0])?.properties ?? [])
      .map(({ key }) => key?.name ?? key?.value),
  );
  return { options, marked: marksIn(file) };
}
/** The names at the top of a file that are still marked to fill in. */
export function marksIn({ code, program }) {
  const marked = new Set();
  for (let at = code.indexOf(fillInMarker); at >= 0; at = code.indexOf(fillInMarker, at + 1)) {
    const holds = (node) => node && node.start <= at && at < node.end;
    const statement = program.body.find(holds);
    const declared = statement?.declaration ?? statement;
    const one = declared?.declarations?.find(holds) ?? declared;
    marked.add(one?.id?.name ?? "");
  }
  return marked;
}
/** The one settings page the widget fits in, or null for a page of its own. */
function settingsPage(project) {
  const own = `${project.app}/invite/page.${project.extension}x`;
  if (project.paths.includes(own)) return null;
  const pages = project.paths
    .filter((path) => path.startsWith(`${project.appRoot}/`) && /\/page\.[jt]sx?$/.test(path))
    .map((path) => ({ path, address: addressOf(path, project.appRoot) }));
  for (const last of ["settings", "account"]) {
    const found = pages.filter(({ address }) => address?.split("/").at(-1) === last);
    if (!found.length) continue;
    const file = found.length === 1 ? project.source(found[0].path) : null;
    if (!file) return null;
    // A layout decides for the pages under it too.
    const layouts = project.paths.filter(
      (path) => /\/layout\.[jt]sx?$/.test(path) && file.path.startsWith(`${posix.dirname(path)}/`),
    );
    if (
      !layouts.every((path) => rendersForOnePerson(project.source(path)?.program ?? file.program))
    )
      return null;
    const answer = editSettingsPage({
      ...file,
      parse: project.parse,
      component: `${project.components}/referrals`,
    });
    if (answer.status === "unrecognized") return null;
    return {
      path: file.path,
      ...(answer.status === "changed"
        ? { edit: { path: file.path, before: file.code, after: answer.code } }
        : {}),
    };
  }
  return null;
}
export function foundIn(project) {
  return ["Next.js", project.auth?.name, project.stripe && "Stripe"].filter(Boolean);
}
