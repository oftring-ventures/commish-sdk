import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { CliError, errorReceipt, fail, requestJson } from "./cli-http.mjs";
import { lookFor } from "./referrals-look.mjs";
import { openSetupBrowser } from "./setup-authorization.mjs";
import { setupAppOrigin } from "./setup-progress.mjs";

// What every referral command shares: how it talks to Commish, waits for a person in the
// browser, writes to the terminal and ends.
export const defaultServer = "https://app.commish.sh";
export const sharedGuidance = {
  invalid_saved_key:
    "COMMISH_REFERRALS_KEY in .env.local isn’t a Test key from this command. Remove that line, then run this again.",
  approval_pending:
    "Nobody has approved this in the browser yet. Run this again to go on with the same link.",
  invalid_response: "Commish answered with something this command can’t use. Run this again.",
  setup_denied: "The request was refused in the browser. Run this again to start over.",
  setup_expired: "The link wasn’t used within an hour. Run this again for a new one.",
  setup_file_conflict: "A file changed while this was running. Run this again to go on.",
  unsafe_file_path:
    "A file that holds a private key is a link to another place: .env.local, or one in .commish. Put a real file there, then run this again.",
  unsafe_file_permissions:
    "Other people on this computer can read a private file in .commish. Delete it, then run this again.",
  live_key_found: ({ file }) =>
    `${file.replace(/^y/, "Y")} has a Live key where this command’s own key belongs. Take it out there, then run this again.`,
  workspace_closing: "This business is closing in Commish, so nothing can be connected to it.",
  setup_state_not_ignored:
    "Git doesn’t ignore .commish/. Add it to .gitignore, then run this again.",
  setup_state_tracked: "Git tracks .commish/, which holds private keys. Stop tracking it first.",
  service_unavailable: "Commish didn’t answer. Run this again to go on where it stopped.",
  rate_limited: "Too many requests. Wait a minute, then run this again.",
  interrupted: "Stopped. Run this again to go on where it stopped.",
};
const resumable = new Set([
  "approval_pending",
  "setup_expired",
  "service_unavailable",
  "rate_limited",
]);

/** Words from elsewhere end up on a terminal, so nothing in them may steer it. */
export function plain(value) {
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
export const temporary = (error) =>
  error instanceof CliError &&
  (error.message === "service_unavailable" || error.detail.retryable === true);

/** A request that a person answers in the browser. */
export function checkedRequest(value, prefix) {
  if (
    !new RegExp(`^${prefix}_[a-f0-9]{32}$`).test(value?.requestId ?? "") ||
    !/^[0-9A-F]{4}-[0-9A-F]{4}$/.test(value.pairingCode ?? "") ||
    !Number.isFinite(Date.parse(value.expiresAt)) ||
    !["pending", "approved", "denied", "expired"].includes(value.status)
  )
    fail("invalid_response");
  return value;
}
/** Shows where to approve a request, and waits until someone answers it there. */
export async function waitForAnswer(request, approvalUrl, { read, until, open, notify, sleep }) {
  notify({
    status: "authorization_required",
    approvalUrl,
    pairingCode: request.pairingCode,
    requestExpiresAt: request.expiresAt,
  });
  const done = open(approvalUrl);
  const expires = Date.parse(request.expiresAt);
  const pause = (ms) => sleep(Math.max(0, Math.min(ms, Math.min(until, expires) - Date.now())));
  let answer = request;
  try {
    while (answer.status === "pending") {
      await pause(2000);
      if (Date.now() >= expires) fail("setup_expired");
      try {
        answer = await read();
      } catch (error) {
        if (!temporary(error)) throw error;
        await pause((error.detail.retryAfter ?? 5) * 1000);
      }
      if (answer.status === "pending" && Date.now() >= until) fail("approval_pending");
    }
  } finally {
    done();
  }
  return answer;
}

export function serverFrom(value) {
  try {
    return setupAppOrigin(value.replace(/\/api\/v1\/?$/, ""));
  } catch {
    return fail("invalid_api_url");
  }
}
export function secondsFrom(value = "3600") {
  if (!/^\d{1,5}$/.test(value)) fail("invalid_arguments");
  return Number(value);
}

/**
 * Runs one command: its events as they happen, one result, and an exit code. `run` gets
 * the options and the tools; `eventText` and `resultText` say the same for a person.
 */
export async function runReferralsCommand(
  args,
  {
    help,
    optionsFrom,
    run,
    eventText,
    resultText,
    guidance,
    exitCode = ({ status }) => (status === "waiting" ? 2 : 0),
  },
  {
    root = process.cwd(),
    stdin = process.stdin,
    stdout = process.stdout,
    out = (value) => console.log(value),
    diagnostic = (value) => console.error(value),
    signals = process,
    env = process.env,
    openBrowser = openSetupBrowser,
    ...tools
  } = {},
) {
  const controller = new AbortController();
  const { signal } = controller;
  const stopNow = () => controller.abort();
  const json = args.includes("--json");
  const look = lookFor(json ? null : stdout, env);
  const finish = ({ edits, ...result }) =>
    out(json ? JSON.stringify(result) : resultText({ ...result, edits }, look).join("\n"));
  const guide = (code, detail) => {
    const text = guidance[code];
    return typeof text === "function" ? text(detail) : text;
  };
  // once: a second signal is no longer intercepted and ends the process immediately.
  signals.once("SIGINT", stopNow);
  signals.once("SIGTERM", stopNow);
  try {
    const options = optionsFrom(args);
    if (options.help) {
      finish(help());
      return 0;
    }
    const interactive =
      !json && !options.noOpen && !options.nonInteractive && look.terminal && stdin.isTTY === true;
    const text = eventText(look, { interactive });
    let spaced = false;
    const result = await run(root, options, {
      ...tools,
      env,
      signal,
      // For a command that asks questions, and draws on the terminal by itself.
      person: interactive ? { look, stdin, stdout, openBrowser, stop: stopNow } : null,
      stdin,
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
    return exitCode(result);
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
