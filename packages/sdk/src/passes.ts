import { createHash } from "node:crypto";

/** What a pass gives the customer who used it. */
export type RedeemedPass = {
  /** The same every time, for your own records. */
  id: string;
  /** What the card says they get, such as “Driftnote Pro”. */
  gives: string;
  /** For how many months it was given, or null for good. */
  months: number | null;
  /**
   * When it ends, or null for good. That is noon UTC on the day after the last one, so
   * that the last day counts in full wherever your customer is.
   */
  until: Date | null;
};
export type PassesOptions = {
  /** Defaults to COMMISH_PASSES_KEY. */
  key?: string;
  /** Includes /api/v1. Defaults to COMMISH_API_URL, then Commish itself. */
  apiUrl?: string;
  fetch?: typeof globalThis.fetch;
};

/** What there is to do, for the errors a code alone doesn't explain. */
const explained: Record<string, string> = {
  missing_key: "Set COMMISH_PASSES_KEY where your app runs. “npx commish add passes” makes one",
  invalid_key: "COMMISH_PASSES_KEY isn’t a key for passes. It starts with cm_pass_",
  invalid_pass_key: "Nobody has allowed this key yet, or someone revoked it",
  missing_customer: "Pass your own ID for whoever is signed in. Sign them in first",
  unreachable: "Commish didn’t answer. The same visit can try again: a pass is never used up twice",
};
/** Never carries the key, the ticket or a customer, or a server's own words. */
export class PassesError extends Error {
  constructor(
    readonly code: string,
    readonly status = 0,
    readonly requestId?: string,
  ) {
    super([`Commish passes: ${code}`, explained[code]].filter(Boolean).join(". "));
    this.name = "PassesError";
  }
}

const keyPattern = /^cm_pass_[A-Za-z0-9_-]{43}$/;
const ticketPattern = /^[A-Za-z0-9_-]{43}$/;
/** Someone waits for a page: three tries, and an end after eight seconds. */
const tries = 3;
const tryMs = 3_000;
const totalMs = 8_000;

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : {};
function parsed(text: string): Fields {
  try {
    return fields(JSON.parse(text));
  } catch {
    return {};
  }
}
function apiBase(value = "https://app.commish.sh/api/v1"): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  const local = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && local))
  )
    throw new PassesError("invalid_api_url");
  return url.href.replace(/\/$/, "");
}
/** The pass in an answer, or null for one that can't be read. */
function passIn(value: unknown): RedeemedPass | null {
  const { id, gives, months, goodThrough } = fields(value);
  if (typeof id !== "string" || typeof gives !== "string" || !id || !gives) return null;
  if (months !== null && !(Number.isSafeInteger(months) && Number(months) > 0)) return null;
  if (goodThrough === null) return { id, gives, months: months as number | null, until: null };
  if (typeof goodThrough !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(goodThrough)) return null;
  const until = new Date(Date.parse(`${goodThrough}T12:00:00.000Z`) + 86_400_000);
  return Number.isNaN(until.getTime())
    ? null
    : { id, gives, months: months as number | null, until };
}

export class Passes {
  constructor(private readonly options: PassesOptions = {}) {}

  /**
   * What the pass gives that someone arrived with. `ticket` is `pass` from the address of
   * the page, and `customerId` is your own ID for whoever is signed in. The first customer
   * who uses a pass keeps it, and asking again for them answers the same, so save what it
   * gives as often as you like.
   *
   * Null when there is nothing to give: no ticket, one that is more than ten minutes old,
   * a pass another customer used, or one that is over. Throws when Commish can't be asked,
   * so that a reload tries again. Only a SHA-256 of the ID leaves your app.
   */
  async redeem(ticket: unknown, customerId: string | number): Promise<RedeemedPass | null> {
    // An address can hold anything, and most visits hold nothing.
    if (typeof ticket !== "string" || !ticketPattern.test(ticket)) return null;
    // Without an ID, everyone would be the same customer.
    const customer =
      typeof customerId === "number" && Number.isSafeInteger(customerId)
        ? String(customerId)
        : customerId;
    if (typeof customer !== "string" || !customer.trim()) throw new PassesError("missing_customer");
    const answer = await this.ask({
      ticket,
      customer: createHash("sha256").update(customer).digest("hex"),
    });
    if (answer.status === "redeemed") {
      const pass = passIn(answer.pass);
      if (pass) return pass;
    } else if (["taken", "ended", "unknown"].includes(String(answer.status))) return null;
    throw new PassesError("invalid_response");
  }

  private async ask(body: { ticket: string; customer: string }): Promise<Fields> {
    const key = this.options.key ?? process.env.COMMISH_PASSES_KEY;
    if (!key) throw new PassesError("missing_key");
    if (!keyPattern.test(key)) throw new PassesError("invalid_key");
    const base = apiBase(this.options.apiUrl ?? process.env.COMMISH_API_URL);
    const deadline = Date.now() + totalMs;
    for (let attempt = 1; ; attempt += 1) {
      let failure: PassesError;
      let wait = 200 * 3 ** (attempt - 1);
      try {
        const response = await (this.options.fetch ?? fetch)(`${base}/passes/redeem`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(Math.max(1, Math.min(tryMs, deadline - Date.now()))),
        });
        const answer = parsed(await response.text());
        if (response.ok) return fields(answer.data);
        const { code, request_id: requestId } = fields(answer.error);
        failure = new PassesError(
          typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : "request_failed",
          response.status,
          typeof requestId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(requestId)
            ? requestId
            : undefined,
        );
        if (response.status !== 429 && response.status < 500) throw failure;
        const after = Number(response.headers.get("retry-after"));
        if (after > 0) wait = Math.max(wait, after * 1000);
      } catch (error) {
        if (error instanceof PassesError) throw error;
        // The cause can hold the address and headers of the request, so it stays out.
        failure = new PassesError("unreachable");
      }
      if (attempt >= tries || Date.now() + wait >= deadline) throw failure;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** Reads the key when it's used, so a build without one still works. */
export const passes = new Passes();
