import { randomBytes } from "node:crypto";
import { CliError } from "./cli-http.mjs";
import { environmentFiles, everyValue, parseEnvironment } from "./referrals-project.mjs";
import {
  readSetupFile,
  removeSetupFile,
  replaceSetupFile,
  writeSetupFile,
} from "./setup-files.mjs";
import { protectPrivateState } from "./setup-progress.mjs";

const stop = (code, detail) => {
  throw new CliError(code, detail);
};
const envFile = ".env.local";
/**
 * What a private file holds, as one variable. People and agents list the names in files
 * called .env and hide what follows “=”, and here that has to hide the key too.
 */
export const stateText = (state) => `COMMISH_SETUP=${JSON.stringify(state)}\n`;
export function stateFrom(text) {
  if (!text.startsWith("COMMISH_SETUP=")) throw new Error("not_a_state_file");
  return JSON.parse(text.slice("COMMISH_SETUP=".length));
}
export const urlName = "COMMISH_API_URL";

function readEnv(root) {
  try {
    return readSetupFile(root, envFile);
  } catch (error) {
    if (error.message === "setup_file_missing") return null;
    throw error;
  }
}
/** The file's text with one more value. An empty one is filled in, `replaces` is replaced; others stay. */
function withValue(text, name, value, replaces) {
  const current = parseEnvironment(text).get(name);
  if (current === value) return text;
  if (current && current === replaces)
    return text.replace(
      new RegExp(`^([ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*["']?)${replaces}`, "gm"),
      (_, start) => `${start}${value}`,
    );
  if (current) stop("env_value_conflict", { name, file: envFile });
  const empty = new RegExp(`^([ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=).*$`, "m");
  if (empty.test(text)) return text.replace(empty, (_, start) => `${start}${value}`);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return `${text}${text && !text.endsWith("\n") ? eol : ""}${name}=${value}${eol}`;
}
/**
 * One key of a project: made here once, kept in a private file until a person allowed it,
 * and then saved where the app reads it. `everywhere` says that production uses it too.
 */
export function projectKey({ stateFile, keyName, prefix, everywhere = false }) {
  const keyPattern = new RegExp(`^${prefix}[A-Za-z0-9_-]{43}$`);
  /** The key the project already has, or null. Anything else in its place stops. */
  function savedKey(root) {
    const live = [
      ...everyValue(root),
      { name: keyName, value: process.env[keyName], file: "your shell" },
    ].find(({ name, value }) => name === keyName && /^cm_live_/.test(value ?? ""));
    if (live) stop("live_key_found", { file: live.file });
    const value = parseEnvironment(readEnv(root) ?? "").get(keyName);
    if (!value) return null;
    if (!keyPattern.test(value)) stop("invalid_saved_key");
    return value;
  }

  /**
   * Stops when the app would read another key or address than the ones saved here. Next.js
   * takes what your shell has first, then .env.development.local, and only then .env.local.
   */
  function checkValues(root, server, defaultServer) {
    const [first, ...others] = environmentFiles;
    const inFiles = (name, files) => everyValue(root, files).find((item) => item.name === name);
    const winner = (name) =>
      process.env[name] === undefined
        ? inFiles(name, [first])
        : { value: process.env[name], file: "your shell" };
    const address = `${server}/api/v1`;
    const isAddress = ({ value }) => value.replace(/\/$/, "") === address;
    const production = everywhere ? inFiles(keyName, [".env.production.local"]) : null;
    const saved = inFiles(keyName, [envFile])?.value;
    if (production && production.value !== saved)
      stop("env_value_shadowed", { name: keyName, file: production.file });
    const key = winner(keyName);
    if (key && key.value !== saved) stop("env_value_shadowed", { name: keyName, file: key.file });
    // In production Next.js takes .env.production.local first. Another server than Commish's
    // own is written to .env.local, which overrules the two after it.
    const built = [".env.production.local"];
    if (server === defaultServer) built.push(envFile, ".env.production", ".env");
    const there = everywhere ? inFiles(urlName, built) : null;
    if (there && !isAddress(there)) stop("env_value_shadowed", { name: urlName, file: there.file });
    const url = winner(urlName);
    if (url && !isAddress(url)) stop("env_value_shadowed", { name: urlName, file: url.file });
    // Another server than Commish's own is written to .env.local, which overrules the rest.
    const rest = server === defaultServer && !url ? inFiles(urlName, others) : null;
    if (rest && !isAddress(rest)) stop("env_value_conflict", { name: urlName, file: rest.file });
  }

  /** This project's key and name, from an earlier run. The key is made once. */
  function readState(root) {
    let text;
    try {
      text = readSetupFile(root, stateFile, { privateFile: true });
    } catch (error) {
      if (error.message === "setup_file_missing") return null;
      throw error;
    }
    try {
      const state = stateFrom(text);
      if (
        state.version === 1 &&
        keyPattern.test(state.key) &&
        typeof state.projectName === "string" &&
        typeof state.server === "string" &&
        (state.replaces === undefined || keyPattern.test(state.replaces))
      )
        return state;
    } catch {
      // Handled below, with every other unreadable state.
    }
    stop("invalid_setup_progress");
  }
  /** `replaces` is a key of this project that Commish ended. It stays saved until the new one works. */
  function startState(root, { projectName, server, replaces }) {
    protectPrivateState(root);
    const state = {
      version: 1,
      key:
        (replaces ? null : savedKey(root)) ?? `${prefix}${randomBytes(32).toString("base64url")}`,
      projectName,
      server,
      ...(replaces ? { replaces } : {}),
    };
    try {
      writeSetupFile(root, stateFile, stateText(state), { privateFile: true });
      return state;
    } catch (error) {
      // Another run got there first: both go on with its key.
      if (error.message === "setup_file_conflict") return readState(root);
      throw error;
    }
  }
  const clearState = (root) => removeSetupFile(root, stateFile);

  /** Saves the key where Next.js reads it. Answers whether anything changed. */
  function saveKey(root, { key, server, replaces }, defaultServer) {
    const before = readEnv(root);
    let after = withValue(before ?? "", keyName, key, replaces);
    if (server !== defaultServer) after = withValue(after, urlName, `${server}/api/v1`);
    if (after === before) return false;
    if (before === null) writeSetupFile(root, envFile, after, { privateFile: true });
    else replaceSetupFile(root, envFile, before, after);
    return true;
  }
  return { savedKey, checkValues, readState, startState, clearState, saveKey };
}
// Both files are named so that “vercel --prod” leaves them out of what it uploads.
export const stateFile = ".commish/referrals/.env.setup.local";
export const keyName = "COMMISH_REFERRALS_KEY";
export const { savedKey, checkValues, readState, startState, clearState, saveKey } = projectKey({
  stateFile,
  keyName,
  prefix: "cm_test_rk_",
});
export const passKeys = projectKey({
  stateFile: ".commish/passes/.env.setup.local",
  keyName: "COMMISH_PASSES_KEY",
  prefix: "cm_pass_",
  // There is one key for Test and Live, so the app must not read another once it's built either.
  everywhere: true,
});
