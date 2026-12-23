import { createHash, randomBytes } from "node:crypto";
import { fail } from "./cli-http.mjs";
import { localOrigin, siteOrigin, systemTools } from "./referrals-checks.mjs";
import { openDockerignore } from "./referrals-docker.mjs";
import {
  checkedRequest,
  defaultServer,
  referralsClient,
  serverFrom,
  temporary,
  waitForAnswer,
} from "./referrals-run.mjs";
import { keyName, readState, savedKey, stateFrom, stateText } from "./referrals-state.mjs";
import { foldersFrom, isOnVercel, openVercel, vercelLink } from "./referrals-vercel.mjs";
import {
  readSetupFile,
  removeInterrupted,
  removeSetupFile,
  replaceSetupFile,
  writeSetupFile,
} from "./setup-files.mjs";
import { protectPrivateState } from "./setup-progress.mjs";

// Both hold the key. Git ignores all of .commish/, but “vercel --prod” uploads this folder
// and doesn't ask git: its own list leaves out “.env.*.local”, in any folder.
export const stateFile = ".commish/referrals/.env.live-state.local";
/** For a host this command can't write to: one line to copy, then delete. */
export const keyFile = ".commish/referrals/.env.live.local";
/** What a live endpoint in Stripe has to send. In Test, `stripe listen` sends everything. */
export const liveEvents = [
  "invoice.paid",
  "charge.refunded",
  "charge.dispute.closed",
  "charge.dispute.created",
  "customer.subscription.created",
  "customer.subscription.updated",
];
const hashOf = (value) => createHash("sha256").update(value).digest("hex");

function readPrivate(root, name, options) {
  try {
    return readSetupFile(root, name, options);
  } catch (error) {
    if (error.message === "setup_file_missing") return null;
    throw error;
  }
}
/** The key of an earlier run, what it is for and how far it came. */
function readLive(root) {
  const text = readPrivate(root, stateFile, { privateFile: true });
  if (text === null) return null;
  try {
    const state = stateFrom(text);
    if (
      state.version === 1 &&
      /^cm_live_rk_[A-Za-z0-9_-]{43}$/.test(state.key) &&
      typeof state.server === "string" &&
      typeof state.project === "string" &&
      (siteOrigin(state.site) ?? localOrigin(state.site)) &&
      typeof state.siteGiven === "boolean" &&
      [null, "vercel", "file"].includes(state.saved) &&
      (state.savedTo === null || typeof state.savedTo === "string")
    )
      return state;
  } catch {
    // Handled below, with every other unreadable state.
  }
  return fail("invalid_live_progress");
}
/** The key is made once. A second run at the same time goes on with the first one's. */
function startLive(root, about) {
  protectPrivateState(root);
  const key = `cm_live_rk_${randomBytes(32).toString("base64url")}`;
  const state = { version: 1, key, ...about, saved: null, savedTo: null };
  try {
    writeSetupFile(root, stateFile, stateText(state), { privateFile: true });
    return state;
  } catch (error) {
    if (error.message !== "setup_file_conflict") throw error;
    return readLive(root) ?? fail("setup_file_conflict");
  }
}
function updateLive(root, { key }, change) {
  for (let attempt = 1; ; attempt += 1) {
    const now = readLive(root);
    // Another run may have ended with this key since, or begun with a new one.
    if (!now) return fail("live_run_ended");
    if (now.key !== key) return fail("setup_file_conflict");
    const next = { ...now, ...change };
    if (stateText(next) === stateText(now)) return next;
    try {
      replaceSetupFile(root, stateFile, stateText(now), stateText(next));
      return next;
    } catch (error) {
      // Two runs can come this far together, and both write the same.
      if (error.message !== "setup_file_conflict" || attempt === 3) throw error;
    }
  }
}
const lineOf = (key) => `${keyName}=${key}\n`;
/** Forgets this key, and never one that another run has made since. */
function clearLive(root, { key }) {
  for (const name of [keyFile, stateFile]) removeInterrupted(root, name, key);
  if (readPrivate(root, keyFile) === lineOf(key)) removeSetupFile(root, keyFile);
  if (readLive(root)?.key === key) removeSetupFile(root, stateFile);
}
function saveToFile(root, key) {
  if (readPrivate(root, keyFile) !== lineOf(key)) removeSetupFile(root, keyFile);
  writeSetupFile(root, keyFile, lineOf(key), { privateFile: true });
}

/** Commish, where the setup in Test found it. */
function serverOf(root, testKey) {
  try {
    const state = readState(root);
    if (state?.key === testKey) return serverFrom(state.server);
  } catch {
    // Only a convenience: --api-url says it too.
  }
  return defaultServer;
}
/** The project's Test key before this one, as a Live key's state names it. */
function replacedBy(root, testKey) {
  try {
    const state = readState(root);
    return state?.key === testKey && state.replaces ? hashOf(state.replaces) : null;
  } catch {
    return null;
  }
}
function checkedLive(value) {
  if (
    !/^wrk_[A-Za-z0-9_-]{12,}$/.test(value?.workspaceId ?? "") ||
    !/^app_[A-Za-z0-9_-]{12,}$/.test(value.applicationId ?? "") ||
    typeof value.projectName !== "string" ||
    typeof value.used !== "boolean" ||
    typeof value.live !== "boolean"
  )
    fail("invalid_response");
  return checkedRequest(value, "rlr");
}

const withoutWww = ({ hostname }) => hostname.replace(/^www\./, "");
/**
 * Opens a friend's page the way a browser does, which makes the site call Commish with
 * the key it has. Nothing secret is sent. The answer only helps to explain a wait: whether
 * the site uses this key is for Commish to say.
 */
async function visit(site, { fetcher = fetch, signal }) {
  let url = new URL("/i/commish-live", site);
  try {
    for (let hop = 0; hop < 5; hop += 1) {
      const response = await fetcher(url.href, {
        redirect: "manual",
        cache: "no-store",
        headers: { "user-agent": "commish-live", accept: "text/html" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      });
      const to = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && to) {
        await response.body?.cancel();
        const next = new URL(to, url);
        // To and from “www.” is still the same site.
        if (next.protocol !== url.protocol || withoutWww(next) !== withoutWww(url))
          return { reason: "redirected", to: siteOrigin(next.origin) };
        url = next;
        continue;
      }
      let text = "";
      const decoder = new TextDecoder();
      for await (const chunk of response.body ?? []) {
        text += decoder.decode(chunk, { stream: true });
        if (text.length > 2_097_152) break;
      }
      const mode = /data-referrals="(live|test|off)"/.exec(text)?.[1];
      if (mode) return { reason: { live: "live_key", test: "test_key", off: "no_key" }[mode] };
      return { reason: [401, 403].includes(response.status) ? "locked" : "no_page" };
    }
    return { reason: "redirected", to: null };
  } catch {
    if (signal.aborted) fail("interrupted");
    return { reason: "unreachable" };
  }
}

/**
 * Where the key goes, and whether it still has to be saved there. An earlier save counts as
 * long as nothing speaks against it: --host, another linked project, or a project on Vercel
 * whose production has no key by this name.
 */
async function findHost(root, { host }, state, { tools = systemTools, signal }) {
  const on = host ?? state?.saved ?? (isOnVercel(root) ? "vercel" : "file");
  const isSaved = !host && state?.saved === on;
  if (on === "file") return { on, isSaved, save: (key) => saveToFile(root, key) };
  const link = vercelLink(root);
  const isOurs = state?.saved === "vercel" && link?.projectId === state.savedTo;
  const open = () =>
    openVercel(root, { tools, signal }).catch((error) => {
      // Then the one that covers more than production by now is the Live key itself.
      if (isOurs && error.message === "vercel_key_shared") fail("vercel_key_spread");
      throw error;
    });
  if (!isSaved || (link && link.projectId !== state.savedTo)) return open();
  try {
    const found = await open();
    return { ...found, isSaved: found.hasKey };
  } catch (error) {
    // Vercel can't be asked now. The wait goes on, and says what to do about a lost key.
    if (signal.aborted || error.message === "vercel_key_spread") throw error;
    return { on, project: state.savedTo, isSaved };
  }
}

/**
 * Makes a Live key, has a person allow it, saves it with the host's production secrets and
 * waits until the site uses it. It can stop anywhere: the next run goes on with the same key.
 */
export async function saveLiveKey(root, options, tools) {
  const { notify, signal, sleep, fetcher } = tools;
  const until = Date.now() + options.waitSeconds * 1000;
  const testKey = savedKey(root) ?? fail("test_key_missing");
  const server = options.server ?? serverOf(root, testKey);
  const project = hashOf(testKey);
  let state = readLive(root);
  // The project was connected again since, with another Test key.
  if (state && state.project === replacedBy(root, testKey))
    state = updateLive(root, state, { project });
  if (state && (state.server !== server || state.project !== project)) {
    clearLive(root, state);
    state = null;
  }
  const host = await findHost(root, options, state, tools);
  const { on, projectName } = host;
  // Another project has its own address, unless a person said which one it is.
  const isMoved = state?.saved === "vercel" && on === "vercel" && host.project !== state.savedTo;
  const site =
    options.site ??
    (state?.siteGiven ? state.site : await host.site?.()) ??
    (isMoved ? null : state?.site) ??
    fail("site_missing");
  const siteGiven = Boolean(options.site ?? state?.siteGiven);
  // An app on this computer is only for trying this out with a stand-in for Commish.
  const isLocal = siteOrigin(site) === null;
  if (isLocal && !localOrigin(server)) fail("invalid_site");
  const earlier = host.isSaved === true;
  notify({ status: "host_found", on, ...(projectName ? { projectName } : {}), site, earlier });

  const start = () => startLive(root, { server, project, site, siteGiven });
  state = state ? updateLive(root, state, { site, siteGiven }) : start();
  const drop = () => {
    clearLive(root, state);
    return fail("live_key_dropped");
  };
  const lost = ["setup_conflict", "invalid_referral_key", "setup_not_approved"];
  const call = async (key, ...request) => {
    try {
      return checkedLive(await referralsClient(server, key, { fetcher, signal })(...request));
    } catch (error) {
      // The Test key asks, and says nothing about the Live one.
      if (key === testKey && error.message === "invalid_referral_key") fail("test_key_revoked");
      if (lost.includes(error.message)) return drop();
      throw error;
    }
  };
  const address = "/api/cli/referrals/live";
  // Commish gets a hash of the key here, and the key itself once a person has seen this.
  const ask = () => call(testKey, "POST", address, { keyHash: hashOf(state.key) });
  const read = () => call(state.key, "GET", address);

  let request = await ask();
  if (request.status === "expired" && !state.saved) {
    clearLive(root, state);
    state = start();
    request = await ask();
  }
  // What the Test key hears doesn't say whether a key from before still works, and one
  // that ended must not take the place of a colleague's that does.
  if (request.status === "approved") request = await read();
  const page = `${server}/dashboard/workspace/setup/${request.workspaceId}/referrals?project=${request.applicationId}`;
  if (request.status === "pending")
    request = await waitForAnswer(request, page, { ...tools, until, read });
  if (request.status !== "approved") {
    if (state.saved) drop();
    clearLive(root, state);
    fail(request.status === "denied" ? "setup_denied" : "setup_expired");
  }
  notify({ status: "approved", projectName: request.projectName });

  let kept = {};
  if (!earlier) {
    kept = (await host.save(state.key)) ?? {};
    state = updateLive(root, state, { saved: on, savedTo: host.project ?? null });
  }
  const saved = { on, site: isLocal ? null : site };
  if (request.saved?.on !== saved.on || request.saved.site !== saved.site)
    request = await call(state.key, "POST", `${address}/saved`, saved);
  const file = on === "file" && readPrivate(root, keyFile) === lineOf(state.key) ? keyFile : null;
  notify({
    status: "saved",
    on,
    name: keyName,
    earlier,
    ...kept,
    ...(on === "file" ? { file } : {}),
  });
  // Used before this save means used somewhere else: that says nothing about this place.
  const usedBefore = !earlier && request.used;
  if (!request.used || usedBefore) {
    const dockerignore = openDockerignore(root, foldersFrom(root), [stateFile, keyFile]);
    if (dockerignore)
      notify({ status: "docker_copies_key", file: dockerignore, add: "**/.commish" });
    notify({
      status: "deploy_needed",
      on,
      site,
      live: request.live,
      events: liveEvents,
      noticed: !usedBefore,
    });
  }
  if (usedBefore) return { version: 1, status: "waiting", reason: "used_before", site, page };

  for (let told; !request.used; ) {
    const seen = await visit(site, { fetcher, signal });
    let wait = 10_000;
    try {
      request = await read();
    } catch (error) {
      if (!temporary(error)) throw error;
      wait = Math.max(wait, (error.detail.retryAfter ?? 0) * 1000);
    }
    if (request.used) break;
    if (seen.reason !== told) notify({ status: "not_used_yet", on, site, ...seen });
    told = seen.reason;
    if (Date.now() >= until) return { version: 1, status: "waiting", site, page };
    await sleep(Math.max(0, Math.min(wait, until - Date.now())));
  }
  clearLive(root, state);
  return { version: 1, status: "in_use", mode: "live", site, live: request.live, page };
}
