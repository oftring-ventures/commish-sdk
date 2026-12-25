import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { CliError } from "./cli-http.mjs";
import {
  readSetupFile,
  removeSetupFile,
  replaceSetupFile,
  writeSetupFile,
} from "./setup-files.mjs";

// This computer's sign-in for passes, and the passes that aren't made yet. They belong to
// the person and not to a project, so they are in the folder where programs keep such things.
export const terminalKey = /^cm_term_[A-Za-z0-9_-]{43}$/;
/** What a file starts from. `signedIn` stays true once this computer ever was. */
const empty = { request: null, unfinished: [], signedIn: false };
const newKey = () => `cm_term_${randomBytes(32).toString("base64url")}`;

/** The folder for a person's settings, and the file in it. One for each Commish server. */
export function passFile(server, defaultServer, { env = process.env, home = homedir() } = {}) {
  const chosen = env.XDG_CONFIG_HOME;
  const root = chosen && isAbsolute(chosen) ? chosen : join(home, ".config");
  const other =
    server === defaultServer ? "" : `-${new URL(server).host.replace(/[^a-z0-9.]/g, "-")}`;
  return { root, name: `commish/passes${other}.json` };
}

const most = 60_000;
const text = (state) => `${JSON.stringify(state, null, 2)}\n`;
const isRequest = (value) =>
  value === null ||
  (typeof value?.id === "string" &&
    typeof value.url === "string" &&
    typeof value.code === "string" &&
    typeof value.asked === "string" &&
    (value.requestId === null || typeof value.requestId === "string") &&
    Number.isFinite(Date.parse(value.expiresAt)));
const isPass = (value) =>
  typeof value?.requestId === "string" &&
  typeof value.person === "string" &&
  Number.isFinite(Date.parse(value.at));
/** How long a pass that was never made is gone on with. */
const day = 86_400_000;
export const samePerson = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

const pathOf = (file) => join(file.root, file.name);
/** Does something with the file. What goes wrong says which file it is. */
function withFile(file, work) {
  try {
    return work();
  } catch (error) {
    throw new CliError(error.code ? "setup_file_unavailable" : error.message, {
      file: pathOf(file),
    });
  }
}
/** What an earlier run left, or null. `body` is what the next save has to find. */
export function readPassState(file, server) {
  let body;
  try {
    body = withFile(file, () => readSetupFile(file.root, file.name, { privateFile: true }));
  } catch (error) {
    if (error.message === "setup_file_missing") return null;
    throw error;
  }
  try {
    const state = JSON.parse(body);
    if (
      state.version === 1 &&
      state.server === server &&
      terminalKey.test(state.key) &&
      isRequest(state.request) &&
      Array.isArray(state.unfinished) &&
      state.unfinished.every(isPass) &&
      typeof state.signedIn === "boolean"
    )
      return { state, body };
  } catch {
    // Handled below, with every other file that isn’t one of ours.
  }
  throw new CliError("invalid_pass_state", { file: pathOf(file) });
}

/**
 * The state of this computer, saved with every change: a closed terminal or a lost answer
 * goes on with the same key, the same page and the same pass.
 */
export function openPassState(file, server) {
  let saved = readPassState(file, server);
  const write = (given) => {
    let state = given;
    // More codes than such a file may hold: they are asked for again after a stop.
    if (Buffer.byteLength(text(state)) > most)
      state = { ...state, unfinished: state.unfinished.map((pass) => ({ ...pass, codes: [] })) };
    const body = text(state);
    withFile(file, () => {
      if (saved) return replaceSetupFile(file.root, file.name, saved.body, body);
      mkdirSync(file.root, { recursive: true, mode: 0o700 });
      const { written } = writeSetupFile(file.root, file.name, body, { privateFile: true });
      if (!written) throw new Error("setup_file_conflict");
    });
    saved = { state, body };
  };
  /** Changes what is there now, which another command may have written since, or removed. */
  const change = (to) => {
    for (let tries = 5; ; tries -= 1) {
      const state = saved?.state ?? { ...empty, version: 1, server, key: newKey() };
      const recent = state.unfinished.filter(({ at }) => Date.now() - Date.parse(at) < day);
      try {
        write({ ...state, ...to({ ...state, unfinished: recent }) });
        return;
      } catch (error) {
        // Changed by another command, or removed because someone signed out there.
        const moved = ["setup_file_conflict", "setup_file_missing"].includes(error.message);
        if (!moved || tries === 1) throw error;
        saved = readPassState(file, server);
      }
    }
  };
  const others = (all, requestId) => all.filter((pass) => pass.requestId !== requestId);
  return {
    get key() {
      return saved?.state.key ?? null;
    },
    /** Whether a person ever allowed it, even if that is over now. */
    get signedIn() {
      return saved?.state.signedIn ?? false;
    },
    /** The page where a person allows this computer, until they answered. */
    get request() {
      return saved?.state.request ?? null;
    },
    /** The last pass that isn’t made yet, with its codes: for this person, if one is named. */
    unfinished(person) {
      return (
        saved?.state.unfinished.findLast(
          (pass) =>
            Date.now() - Date.parse(pass.at) < day && (!person || samePerson(pass.person, person)),
        ) ?? null
      );
    },
    /** What someone chose in the browser for this pass, or nothing yet. */
    settled: (requestId) =>
      saved?.state.unfinished.find((pass) => pass.requestId === requestId)?.settled ?? {},
    /**
     * A new key in place of the one there is, which never worked or doesn’t any more. False
     * when another command has put a new one there, or asked with this one: that one stays.
     */
    renew() {
      const { key, request } = saved?.state ?? {};
      let renewed;
      change((now) => {
        renewed = !key || (now.key === key && (!now.request || now.request.id === request?.id));
        return key && renewed ? { key: newKey(), request: null } : {};
      });
      return renewed;
    },
    /** Keeps the request this key made. False when the key isn’t the one there any more. */
    asked(request) {
      const { key } = saved.state;
      change((now) => (now.key === key ? { request } : {}));
      return saved.state.key === key;
    },
    /** Someone allowed this key. What they chose there is for the pass that it asked with. */
    allowed(settled) {
      const { key, request } = saved.state;
      const asked = JSON.parse(request?.asked ?? "null");
      // Commish answers with what was asked for where they chose nothing.
      const entry = settled?.entry === asked?.entry ? null : settled?.entry;
      change((now) => {
        // Someone signed out just now, which ended this key. A newer sign-in stays.
        if (now.key !== key) return {};
        const unfinished = now.unfinished.map((pass) =>
          pass.requestId === request?.requestId
            ? { ...pass, settled: { ...settled, entry } }
            : pass,
        );
        return { request: null, signedIn: true, unfinished };
      });
    },
    start: (pass) =>
      change(({ unfinished }) => {
        const settled = unfinished.find(({ requestId }) => requestId === pass.requestId)?.settled;
        const now = { ...pass, ...(settled ? { settled } : {}), at: new Date().toISOString() };
        return { unfinished: [...others(unfinished, pass.requestId).slice(-9), now] };
      }),
    finish: (requestId) =>
      change(({ unfinished }) => ({ unfinished: others(unfinished, requestId) })),
    clear() {
      if (saved) withFile(file, () => removeSetupFile(file.root, file.name));
      saved = null;
    },
  };
}
