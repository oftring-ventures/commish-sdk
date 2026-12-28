import { randomBytes } from "node:crypto";
import { readDiagnostics } from "./doctor-command.mjs";
import { managementClient, tokenHash } from "./management-client.mjs";
import { appStoreId } from "./setup-config.mjs";
import { readSetupFile, writeSetupFile } from "./setup-files.mjs";

// What setup does for a product whose customers pay in its iPhone app, in place
// of a website and Stripe: the app on record, its key, and RevenueCat's webhook.
const fail = (code) => {
  throw new Error(code);
};
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const line = (v, max) =>
  typeof v === "string" && v.length > 0 && v.length <= max && !/\p{Cc}/u.test(v);

// The value RevenueCat sends serves the whole business. Each one it ever had is
// kept under its number, so a new one never overwrites a file.
const valuePath = (workspaceId, number) => `.commish/revenuecat/${workspaceId}-${number}.txt`;
function readValue(root, path, recover = true) {
  let text;
  try {
    text = readSetupFile(root, path, { privateFile: true, recover });
  } catch (error) {
    if (error.message === "setup_file_missing") return null;
    throw error;
  }
  const value = /^(cm_rc_[A-Za-z0-9_-]{43})\n$/.exec(text)?.[1];
  return value ?? fail("setup_file_conflict");
}
// Written once Commish has taken the value. A file alone doesn't say so: the
// request may have been refused, or never have arrived, and someone else's value
// can have the same number.
const proofPath = (workspaceId, number) => valuePath(workspaceId, number).replace(/txt$/, "json");
const proof = (value) => `${JSON.stringify({ valueHash: tokenHash(value) })}\n`;
/** The file with the value of this number, or null when this folder doesn't have it. */
export function heldRevenueCatValue(root, workspaceId, number) {
  const path = valuePath(workspaceId, number);
  try {
    const value = readValue(root, path, false),
      options = { privateFile: true, recover: false };
    return value && readSetupFile(root, proofPath(workspaceId, number), options) === proof(value)
      ? path
      : null;
  } catch {
    return null;
  }
}
export function readRevenueCatConnection(value) {
  if (value === null) return null;
  let address;
  try {
    address = new URL(value.address);
  } catch {
    fail("invalid_response");
  }
  if (
    !Number.isInteger(value.valueNumber) ||
    value.valueNumber < 1 ||
    (value.reachedAt !== null && !Number.isFinite(Date.parse(value.reachedAt))) ||
    address.username ||
    address.password ||
    !(
      address.protocol === "https:" ||
      (address.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(address.hostname))
    )
  )
    fail("invalid_response");
  return {
    webhookUrl: address.href,
    valueNumber: value.valueNumber,
    connected: value.reachedAt !== null,
  };
}
// Work elsewhere in the business, a gateway or Apple can make a call fail for a
// moment. Each of these calls can be sent again as it was.
const passes = (error) =>
  ["busy", "service_unavailable"].includes(error?.message) || error?.detail?.httpStatus >= 500;
const patient = (once, sleep) => async (operation, input) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await once(operation, input);
    } catch (error) {
      if (!passes(error) || attempt === 4) throw error;
      await sleep(Math.min(error.detail?.retryAfter ?? 5, 30) * 1000);
    }
  }
};
const readConnection = async (call) =>
  readRevenueCatConnection((await call("revenuecat.get")).connection ?? null);

// Setup makes the value and sends only its hash. It never ends a value that is
// in use unless it was asked to, and then only one this folder doesn't hold, so
// running the same command again changes nothing.
export async function setRevenueCatValue(root, call, { workspaceId, renew = false }) {
  const current = await readConnection(call),
    send = async (value, replaces) => {
      const connection = readRevenueCatConnection(
        (await call("revenuecat.set_value", { valueHash: tokenHash(value), replaces })).connection,
      );
      writeSetupFile(root, proofPath(workspaceId, connection.valueNumber), proof(value), {
        privateFile: true,
      });
      return connection;
    };
  if (current) {
    const path = valuePath(workspaceId, current.valueNumber),
      value = readValue(root, path);
    if (value)
      try {
        // With nothing to replace, the value in use answers for itself and any
        // other is refused.
        return { connection: await send(value, null), valueFile: path };
      } catch (error) {
        if (error.message !== "revenuecat_value_changed") throw error;
      }
    if (!renew) return { connection: current, valueFile: null };
  }
  const path = valuePath(workspaceId, (current?.valueNumber ?? 0) + 1);
  // Saved before it is sent: a lost answer is asked for again with the same one.
  let value = readValue(root, path);
  if (!value) {
    value = `cm_rc_${randomBytes(32).toString("base64url")}`;
    writeSetupFile(root, path, `${value}\n`, { privateFile: true });
  }
  return { connection: await send(value, current?.valueNumber ?? null), valueFile: path };
}

// Puts on record what is missing and leaves the rest: once the product has a
// Live offer, access for Test can't write what is there already either.
export async function provisionApp(call, mode, { applicationId, programId, address }) {
  const report = (
    await readDiagnostics(
      { mode, call: async (operation, input) => ({ data: await call(operation, input) }) },
      programId,
    )
  ).data;
  if (!report.app) await call("applications.set_checkout", { applicationId, checkoutKind: "app" });
  let app = report.app?.listing ?? null;
  if (app?.storeAppId !== appStoreId(address))
    app = (await call("applications.set_app", { applicationId, address })).app;
  // A product has one app key: asked again, Commish answers with the same one and
  // makes no other. It is no secret. It ships inside the app, where anyone can read
  // it, and it only says which product a code is for, so it is shown in full.
  const { appKey } = await call("app_keys.create", { applicationId });
  if (
    !record(app) ||
    !/^[0-9]{1,20}$/.test(app.storeAppId ?? "") ||
    !/^[A-Za-z0-9.-]{1,155}$/.test(app.bundleId ?? "") ||
    !line(app.name, 200) ||
    !/^cm_app_[A-Za-z0-9_-]{43}$/.test(appKey?.key ?? "")
  )
    fail("invalid_response");
  return {
    storeAppId: app.storeAppId,
    name: app.name,
    bundleId: app.bundleId,
    appKey: appKey.key,
  };
}

/**
 * Provisions a product that sells in an app and waits for RevenueCat. The value
 * comes first: it is refused ten minutes after the authenticator check, and
 * that check can be a few minutes older than the approval.
 */
export async function setupApp(
  root,
  config,
  { workspaceId, authFile, progress, provision, renew, waitSeconds },
  { notify, now, sleep, signal, client = managementClient },
) {
  const active = () => {
    if (signal?.aborted) fail("setup_interrupted");
  };
  const access = client({ root, env: {}, mode: config.mode, authFile, signal }),
    once = async (operation, input) => (await access.call(operation, input)).data,
    call = patient(once, sleep);
  let { connection, valueFile } = await setRevenueCatValue(root, call, { workspaceId, renew });
  active();
  const { readinessInput: _, ...result } = await provision();
  active();
  const app = await provisionApp(call, config.mode, {
    applicationId: result.applicationId,
    programId: result.programId,
    address: config.app.address,
  });
  // From here on nothing is missing that only setup can make.
  progress.save("app", { id: result.applicationId });
  active();
  notify({
    status: "provisioned",
    mode: result.mode,
    workspaceId: result.workspaceId,
    applicationId: result.applicationId,
    programId: result.programId,
    appKey: app.appKey,
    credentialsFile: null,
    webhookFile: result.webhookFile,
  });
  const action = () => ({
    action: "connect_revenuecat",
    url: "https://app.revenuecat.com",
    webhookUrl: connection.webhookUrl,
    authorizationHeaderFile: valueFile,
  });
  if (!connection.connected) {
    const deadline = now() + waitSeconds * 1000,
      ask = () => notify({ status: "browser_action_required", mode: result.mode, ...action() });
    ask();
    while (!connection.connected && now() < deadline) {
      active();
      await sleep(Math.min(5000, deadline - now()));
      try {
        const previous = connection.valueNumber;
        connection = (await readConnection(once)) ?? connection;
        if (connection.valueNumber !== previous) {
          // Someone replaced the value meanwhile, so the file named above is dead.
          valueFile = heldRevenueCatValue(root, workspaceId, connection.valueNumber);
          if (!connection.connected) ask();
        }
      } catch (error) {
        const limited = error?.message === "rate_limited";
        if (!limited && !passes(error)) throw error;
        notify({ status: "waiting", code: limited ? "rate_limited" : "service_unavailable" });
        if (limited) await sleep(Math.max(0, Math.min(60_000, deadline - now())));
      }
    }
    active();
    if (connection.connected) notify({ status: "revenuecat_connected" });
  }
  return {
    ...result,
    app,
    revenuecat: {
      connected: connection.connected,
      webhookUrl: connection.webhookUrl,
      authorizationHeaderFile: valueFile,
    },
    ...(connection.connected ? {} : { browserActions: [action()] }),
    ...(connection.connected || valueFile ? {} : { code: "revenuecat_value_not_here" }),
    status: connection.connected ? "configured" : "action_required",
  };
}
