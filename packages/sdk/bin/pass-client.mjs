import { fail } from "./cli-http.mjs";
import { referralsClient } from "./referrals-run.mjs";

// What `commish pass` asks Commish, and what it takes for an answer. Everything is checked
// before it is used: these words and links end up on a person’s terminal.
export const metals = ["commish", "light", "own", "ink", "steel", "brass"];
const color = /^#[0-9a-f]{6}$/;
const check = (is) => {
  if (!is) fail("invalid_response");
};
const text = (value) => typeof value === "string" && value !== "";
const textOrNone = (value) => value === null || text(value);
const months = (value) => value === null || (Number.isInteger(value) && value > 0);
const date = (value) => Number.isFinite(Date.parse(value));
const entry = (value) => value === "code" || value === "app";

/** The page to open is on the same server, and ends in the code both sides show. */
export function requestOf(value, server) {
  const code = `${value?.id?.slice(0, 4)}-${value?.id?.slice(4, 8)}`.toUpperCase();
  check(
    /^[2-9a-hjkmnp-tv-z]{12}$/.test(value?.id ?? "") &&
      value.url === `${server}/passes/${value.id}` &&
      value.code === code &&
      date(value.expiresAt),
  );
  return { id: value.id, url: value.url, code, expiresAt: value.expiresAt };
}
function terminalOf(value) {
  if (value?.status === "waiting" || value?.status === "denied") return { status: value.status };
  const { maker, settled } = value ?? {};
  check(
    value?.status === "signed_in" &&
      date(value.expiresAt) &&
      text(maker?.business) &&
      (maker.sender === null || maker.sender?.color === null || color.test(maker.sender?.color)) &&
      typeof maker.turnedOff === "boolean" &&
      typeof maker.app === "boolean" &&
      Array.isArray(maker.codes) &&
      maker.codes.every((item) => text(item?.gives) && months(item.months) && item.left >= 0) &&
      (maker.last === null ||
        (text(maker.last?.gives) &&
          months(maker.last.months) &&
          metals.includes(maker.last.finish) &&
          entry(maker.last.entry))) &&
      (settled === null ||
        ((settled?.entry === null || entry(settled?.entry)) &&
          (settled.finish === null || metals.includes(settled.finish)))),
  );
  return value;
}
const statuses = ["made", "opened", "claimed", "revoked", "expired"];
function passOf(value) {
  let link;
  try {
    link = new URL(value.link);
  } catch {
    fail("invalid_response");
  }
  check(
    /^pas_[A-Za-z0-9_-]{12,}$/.test(value.id) &&
      statuses.includes(value.status) &&
      text(value.address) &&
      link.pathname === `/for/${value.address}` &&
      (link.protocol === "https:" || ["127.0.0.1", "localhost"].includes(link.hostname)) &&
      text(value.gives) &&
      textOrNone(value.person) &&
      months(value.months) &&
      typeof value.needsApp === "boolean" &&
      date(value.createdAt),
  );
  return value;
}

export function passClient(server, key, options) {
  const ask = referralsClient(server, key, options);
  return {
    /** Asks a person to let this computer make passes. The same again gets the same page. */
    signIn: async ({ computer, agent, pass }) =>
      requestOf(await ask("POST", "/api/cli/passes/sign-in", { computer, agent, pass }), server),
    read: async () => terminalOf(await ask("GET", "/api/cli/passes/sign-in")),
    signOut: () => ask("DELETE", "/api/cli/passes/sign-in"),
    /** The same `requestId` gives the same pass, so a lost answer can be asked for again. */
    make: async (pass) => {
      const answer = await ask("POST", "/api/cli/passes", { action: "make", ...pass });
      if (answer?.status === "made") {
        check(Number.isInteger(answer.codesLeft));
        return { ...answer, pass: passOf(answer.pass) };
      }
      check(text(answer?.status));
      return answer;
    },
    revoke: async (id) => {
      const answer = await ask("POST", "/api/cli/passes", { action: "revoke", id });
      check(["revoked", "claimed", "expired"].includes(answer?.status));
      return { ...answer, pass: passOf(answer.pass) };
    },
    /** Fifty passes, the newest first. */
    list: async (before) => {
      const answer = await ask(
        "GET",
        `/api/cli/passes${before ? `?${new URLSearchParams({ before })}` : ""}`,
      );
      check(Array.isArray(answer?.passes) && typeof answer.more === "boolean");
      return { ...answer, passes: answer.passes.map(passOf) };
    },
  };
}
