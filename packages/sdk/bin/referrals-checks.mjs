import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { createReferrals } from "../dist/referrals.js";
import { planReferrals, readEnvironment, readProject } from "./referrals-project.mjs";
import { keyName } from "./referrals-state.mjs";

/** What the app's own pages recognise, so a check is never counted as a visit. */
const agent = "commish-setup";
const local = /^(?:localhost|127\.0\.0\.1|\[::1\]|(?:[a-z0-9-]{1,63}\.){1,4}localhost)$/;
/** Only an app on this computer, as an origin, or null. */
export function localOrigin(value) {
  try {
    const url = new URL(value);
    const plain =
      url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
    return plain && /^https?:$/.test(url.protocol) && local.test(url.hostname) ? url.origin : null;
  } catch {
    return null;
  }
}

/** The origin of a public site, or null: https, a name, and nothing after it. */
export function siteOrigin(value) {
  try {
    const url = new URL(value);
    const plain =
      url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
    // The last part of a name starts with a letter. An address in numbers has none.
    const name = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
    const named = url.hostname.length <= 253 && name.test(url.hostname);
    return plain && named && url.protocol === "https:" && !url.port && !local.test(url.hostname)
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

const onPath = (name, path = process.env.PATH ?? "") =>
  path.split(delimiter).some((folder) => {
    try {
      accessSync(join(folder || ".", name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
/**
 * Runs a tool of the developer's and keeps what it prints to itself. Stripe's own tool
 * would use an exported STRIPE_API_KEY, whatever it is, so no tool ever gets one. A secret
 * goes in as `input`, never as an argument, which other programs could read.
 */
function runTool(command, args, { timeout, signal, cwd, input, env: own }) {
  const { STRIPE_API_KEY: _, ...env } = { ...process.env, ...own };
  return new Promise((settle) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
      shell: false,
      timeout,
      signal,
    });
    // A tool that ends without reading it says so with its exit code.
    child.stdin?.on("error", () => {}).end(input);
    let output = "";
    child.stdout.on("data", (chunk) => {
      if (output.length < 1_048_576) output += chunk;
    });
    child.once("error", () => settle({ code: 1, output }));
    child.once("close", (code) => settle({ code, output }));
  });
}
export const systemTools = { onPath, runTool };

/** The addresses this app could be at, the likeliest first, and whether it names its port. */
function candidates({ manifest }, environment) {
  const script = String(manifest.scripts?.[startScript(manifest)] ?? "");
  const port =
    /(?:\s-p|--port)[\s=]*(\d{2,5})\b/.exec(script)?.[1] ??
    /\bPORT=(\d{2,5})\b/.exec(script)?.[1] ??
    /^\d{2,5}$/.exec(process.env.PORT ?? environment.get("PORT")?.value ?? "")?.[0];
  const ports = new Set([port ?? "3000", "3000", "3001", "3002", "3003"]);
  return {
    isNamed: Boolean(port),
    origins: [...ports].map((value) => `http://localhost:${value}`),
  };
}

/** The name of the app's own script that starts it, if there is one. */
function startScript(manifest) {
  const scripts = Object.entries(manifest.scripts ?? {}).filter(
    ([name, run]) => typeof run === "string" && !/\s/.test(name),
  );
  const [script] =
    scripts.find(([name]) => name === "dev") ??
    scripts.find(([, run]) => /\bnext\s+dev\b/.test(run)) ??
    scripts.find(([name]) => /^(?:develop|start|serve)\b/.test(name)) ??
    [];
  return script;
}
/** What starts this app: its own script, whatever it is called. */
export function startCommand({ manifest, manager }) {
  const script = startScript(manifest);
  if (script) return `${{ npm: "npm run", bun: "bun run" }[manager] ?? manager} ${script}`;
  return `${{ npm: "npx", pnpm: "pnpm exec", bun: "bunx" }[manager] ?? manager} next dev`;
}

/**
 * Looks at the five things as they really are: the code, the app on this computer
 * and Stripe's own command-line tool. Each look answers a status for each, with
 * what to do about the ones that need it.
 */
export function createChecks(
  root,
  {
    name,
    appUrl,
    code,
    signal,
    tools = systemTools,
    now = Date.now,
    until = Number.POSITIVE_INFINITY,
    onTestEvent = () => {},
  },
) {
  const environment = () => {
    try {
      return readEnvironment(root);
    } catch {
      return new Map();
    }
  };
  let project = readProject(root, { name });
  let plan = planReferrals(project);
  let reward = null;
  const start = startCommand(project);
  let found = appUrl ?? null;
  let events = { sent: 0, last: 0 };

  /** A look that has begun ends soon after the time to wait is over. */
  const within = (ms) => Math.max(2_000, Math.min(ms, until - now()));
  async function open(origin, path) {
    try {
      const response = await fetch(origin + path, {
        redirect: "manual",
        cache: "no-store",
        headers: { "user-agent": agent, accept: "text/html" },
        // The first visit in development waits for the page to be compiled.
        signal: AbortSignal.any([signal, AbortSignal.timeout(within(45_000))]),
      });
      let text = "";
      const decoder = new TextDecoder();
      for await (const chunk of response.body ?? []) {
        text += decoder.decode(chunk, { stream: true });
        if (text.length > 2_097_152) break;
      }
      const mode = /data-referrals="([a-z]+)"/.exec(text)?.[1] ?? null;
      // Another project of theirs can be running, with referrals of its own. This one has a
      // Test key, so one in Live is never it.
      const key = environment().get(keyName)?.value;
      const isOurs = () => text.includes(`data-project="${createReferrals({ key }).project}"`);
      const other = key && (mode === "live" || (mode === "test" && !isOurs()));
      return { status: response.status, mode: other ? null : mode };
    } catch {
      return null;
    }
  }
  /** Finds the app by its own friend's page, since any port can hold another app. */
  async function findApp() {
    const { isNamed, origins } = appUrl
      ? { isNamed: true, origins: [appUrl] }
      : candidates(project, environment());
    if (found) {
      const answer = await open(found, `/i/${code}`);
      if (answer?.mode === "test") return { origin: found, answer };
    }
    const answers = await Promise.all(
      origins.map(async (origin) => ({ origin, answer: await open(origin, `/i/${code}`) })),
    );
    const best =
      answers.find(({ answer }) => answer?.mode === "test") ??
      // Without a key it can be any project's, so it has to be where this one starts.
      answers.slice(0, isNamed ? 1 : undefined).find(({ answer }) => answer?.mode) ??
      answers.slice(0, 1).find(({ answer }) => answer);
    found = best?.answer.mode ? best.origin : (appUrl ?? null);
    return best ?? null;
  }

  const blocked = (reason, detail, tip, run) => ({ status: "blocked", reason, detail, tip, run });
  function editNeeded(step) {
    const [todo] = step.missing;
    const { file, instruction, snippet } = todo;
    return { ...blocked("edit_needed", file ?? undefined, instruction), snippet, byHand: true };
  }

  function linksStep(step, app) {
    if (!app)
      return blocked("app_not_running", start, "Start your app, in another terminal:", start);
    const { status, mode } = app.answer;
    if (mode === "test") return { status: "done", detail: step.file };
    if (mode)
      return blocked(
        "not_connected",
        undefined,
        "Your app is running without its key. Stop it, then start it again:",
        start,
      );
    const gate = project.paths.find((path) => /^(?:src\/)?(?:middleware|proxy)\.[jt]s$/.test(path));
    if (status >= 300 && status < 400 && gate)
      return {
        ...blocked(
          "edit_needed",
          gate,
          `${gate} sends people who open /i/${code} somewhere else. Let addresses that start with /i/ through, before it asks anyone to sign in:`,
        ),
        snippet: `if (request.nextUrl.pathname.startsWith("/i/")) return NextResponse.next();`,
      };
    return blocked(
      "not_connected",
      step.file,
      status >= 500
        ? `Your app answered /i/${code} with an error. Its own terminal says why.`
        : `${app.origin}/i/${code} doesn’t show the friend’s page. If another app is running there, stop it, then start this one:`,
      status >= 500 ? undefined : start,
    );
  }

  async function signupsStep(step, app) {
    if (app?.answer.mode !== "test") return { status: "waiting", detail: step.file };
    if (project.auth?.kind === "better-auth") {
      const answer = await open(app.origin, "/api/auth/ok");
      if (answer?.status >= 500)
        return blocked(
          "not_connected",
          step.file,
          "Your sign-up answers with an error. Your app’s own terminal says why.",
        );
    }
    return { status: "done", detail: step.file };
  }

  /** Newer versions of Stripe’s tool forward nothing until told which events. Older ones refuse to be told all. */
  let told;
  async function namesEvents() {
    if (told === undefined) {
      const help = await tools.runTool("stripe", ["listen", "--help"], { timeout: 10_000, signal });
      // No answer says nothing about the version, so the next look asks again.
      if (help.code !== 0) return true;
      told = help.output.includes("--all-snapshot");
    }
    return told;
  }
  async function paymentsStep(step, app, heard) {
    const detail = step.file ?? undefined;
    if (heard) return { status: "done", detail };
    if (app?.answer.mode !== "test") return { status: "waiting", detail };
    const exported = process.env.STRIPE_API_KEY;
    if (exported && !/^[sr]k_test_/.test(exported))
      return blocked(
        "not_connected",
        undefined,
        "STRIPE_API_KEY in this terminal isn’t a test key, so nothing is sent to Stripe from here. Take it out, then run this command again:",
        "unset STRIPE_API_KEY",
      );
    const { host } = new URL(app.origin);
    const target = step.address ? `${host}${step.address}` : undefined;
    const installed = tools.onPath("stripe");
    // Someone who installs it now gets a version that has to be told which events.
    const every = !installed || (await namesEvents()) ? "--all-snapshot " : "";
    const listen = `stripe listen ${every}--forward-to ${target ?? `${host}/<your webhook’s path>`}`;
    const shown = target && every ? `${every}--forward-to ${target}` : target;
    if (!installed)
      return blocked(
        "stripe_cli_missing",
        undefined,
        `Stripe can’t reach your computer without its command-line tool. Install it from https://docs.stripe.com/stripe-cli, sign in with “stripe login”, then leave this running:`,
        listen,
      );
    const { secretName } = step;
    const unsaved = secretName && !process.env[secretName] && !environment().get(secretName)?.value;
    const { code: listed, output } = await tools.runTool("ps", ["-axo", "command="], {
      timeout: 5000,
      signal,
    });
    const listening = output
      .split("\n")
      .filter((line) => /(?:^|\/)stripe\s(?:.*\s)?listen(?:\s|$)/.test(line));
    const { port } = new URL(app.origin);
    const forwards = listening.some(
      (line) =>
        (!port || new RegExp(`:${port}(?!\\d)`).test(line)) &&
        (!step.address || line.includes(step.address)),
    );
    const save = `Save the signing secret it prints as ${secretName} in .env.local.`;
    if (listed === 0 && !forwards)
      return blocked(
        "stripe_not_forwarding",
        shown,
        `${listening.length ? "Stripe is forwarding somewhere else." : "Stripe isn’t forwarding to this computer."} Run this in another terminal and leave it open.${unsaved ? ` ${save}` : ""}`,
        listen,
      );
    if (unsaved)
      return blocked(
        "stripe_not_forwarding",
        shown,
        `Your app can’t check that events come from Stripe yet. ${save} This prints it:`,
        listen,
      );
    // Stripe only has something to forward once something happens there.
    if (now() - events.last < 20_000) return { status: "working", detail };
    if (events.sent < 3) {
      if (!events.sent) onTestEvent();
      events = { sent: events.sent + 1, last: now() };
      await tools.runTool("stripe", ["trigger", "customer.created"], {
        timeout: within(30_000),
        signal,
      });
      return { status: "working", detail };
    }
    return blocked(
      "stripe_not_forwarding",
      shown,
      `Stripe sent three test events, but your app didn’t accept them. ${secretName ?? "Your webhook’s signing secret"} has to be the one “stripe listen” prints, and your app has to be started again after it changes. Then run this command again, with this still running:`,
      listen,
    );
  }

  return {
    /**
     * One look at everything. `heard` is whether Commish has had a Stripe event, and
     * `kind` what the business gives as a reward, once Commish has said so.
     */
    async look(heard, kind = null) {
      if (kind !== reward || plan.steps.some((step) => step.missing.length))
        try {
          project = readProject(root, { name });
          plan = planReferrals(project, kind);
          reward = kind;
        } catch {
          // A file is being saved right now. The next look reads it whole.
        }
      const [keys, widget, links, signups, payments] = plan.steps;
      const app = await findApp();
      const connected = app?.answer.mode === "test";
      return {
        appUrl: connected ? app.origin : null,
        steps: {
          keys: { status: "done", detail: keys.file },
          widget: widget.missing.length
            ? editNeeded(widget)
            : { status: "done", detail: widget.file },
          links: linksStep(links, app),
          signups: signups.missing.length ? editNeeded(signups) : await signupsStep(signups, app),
          payments: payments.missing.length
            ? editNeeded(payments)
            : await paymentsStep(payments, app, heard),
        },
      };
    },
  };
}
