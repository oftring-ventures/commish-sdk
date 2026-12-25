export type CommishBrowserOptions = {
  publishableKey: string;
  applicationId: string;
  capturePath?: string;
};

const captureRequests = new Map<string, Promise<boolean>>();
const CAPTURE_ID_STORAGE_KEY = "commish_capture_id";
const OLD_CODE_STORAGE_KEY = "commish_old_code";
const HOUR = 3_600_000;
const oldCodeCaptureIds = new Map<string, string>();
let fallbackCaptureId: string | undefined;

function createCaptureId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function getCaptureId(): string {
  try {
    const existing = window.sessionStorage.getItem(CAPTURE_ID_STORAGE_KEY);
    if (existing && /^[a-f\d]{32}$/.test(existing)) return existing;
    const created = createCaptureId();
    window.sessionStorage.setItem(CAPTURE_ID_STORAGE_KEY, created);
    return created;
  } catch {
    fallbackCaptureId ??= createCaptureId();
    return fallbackCaptureId;
  }
}

/**
 * The code in a link a partner shared before the business moved to Commish, as in
 * `?aff=1042`. Capitals make no difference to whose it is.
 */
function oldCodeIn(url: URL): string | null {
  const code = (url.searchParams.get("aff") ?? "").toLowerCase();
  return /^[a-z0-9_.~-]{1,64}$/.test(code) ? code : null;
}

/** The newest visit this browser kept here, and the old code in its address, if any. */
function lastVisit(applicationId: string): { code: string | null; at: number } | null {
  try {
    const value = JSON.parse(window.localStorage.getItem(OLD_CODE_STORAGE_KEY) ?? "null");
    return value?.applicationId === applicationId && typeof value.at === "number"
      ? { code: typeof value.code === "string" ? value.code : null, at: value.at }
      : null;
  } catch {
    return null;
  }
}

function rememberVisit(applicationId: string, code: string | null): void {
  try {
    window.localStorage.setItem(
      OLD_CODE_STORAGE_KEY,
      JSON.stringify({ applicationId, code, at: Date.now() }),
    );
  } catch {
    // Storage is off: the next page with the code is another visit.
  }
}

/**
 * Whether this page with an old code is no new visit. The code stays in the address, because
 * the tool the business is leaving may still read it. So a reload, Back and a link within the
 * website bring it again, though nobody clicked a partner's link: they keep whoever the
 * browser remembers. So does the same code within the hour.
 */
function isSameVisit(code: string, last: { code: string | null; at: number }, url: URL): boolean {
  const opened = globalThis.performance?.getEntriesByType?.("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;
  if (opened?.type === "reload" || opened?.type === "back_forward") return true;
  try {
    // The page that was opened had another code or none: a link within the website led here.
    if (opened && oldCodeIn(new URL(opened.name)) !== code) return true;
    if (new URL(globalThis.document.referrer).origin === url.origin) return true;
  } catch {
    // No referrer, or none that is an address.
  }
  const since = Date.now() - last.at;
  return last.code === code && since >= 0 && since < HOUR;
}

/**
 * Sends the visit once for this page. `null` when Commish couldn't be asked, so a later call
 * tries again; `false` when no partner earns from the code, which is asked once.
 */
async function captureOldCode(
  target: URL,
  options: CommishBrowserOptions,
  code: string,
  requestKey: string,
): Promise<boolean | null> {
  const captureId = oldCodeCaptureIds.get(requestKey) ?? createCaptureId();
  oldCodeCaptureIds.set(requestKey, captureId);
  try {
    const response = await fetch(target.href, {
      method: "POST",
      redirect: "error",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        "x-commish-capture-id": captureId,
        "x-commish-publishable-key": options.publishableKey,
      },
      body: JSON.stringify({ code, origin: target.origin, applicationId: options.applicationId }),
    });
    if (response.status === 429 || response.status > 499) return null;
    if (!response.ok) return false;
    const answer = (await response.json()) as { data?: { captured?: unknown } } | null;
    if (answer?.data?.captured !== true) return false;
    rememberVisit(options.applicationId, code);
    return true;
  } catch {
    return null;
  }
}

/**
 * Keeps the partner who sent this visitor, from a Commish link or from a link the partner
 * shared before the business moved to Commish (`?aff=1042`, Live only).
 */
export function captureReferral(options: CommishBrowserOptions): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (
    typeof options.publishableKey !== "string" ||
    !/^cm_(?:test|live)_pk_[A-Za-z0-9_-]{12,}$/.test(options.publishableKey)
  )
    return Promise.resolve(false);
  const url = new URL(window.location.href);
  const token = url.searchParams.get("commish_ref");
  const code =
    options.publishableKey.startsWith("cm_live_") && url.protocol === "https:"
      ? oldCodeIn(url)
      : null;
  if (!token && !code) return Promise.resolve(false);
  const capturePath = options.capturePath ?? "/api/commish/attribution";
  let target: URL;
  try {
    target = new URL(capturePath, url);
    if (target.origin !== url.origin || target.username || target.password)
      return Promise.resolve(false);
  } catch {
    return Promise.resolve(false);
  }
  const requestKey = `${target.href}\u0000${options.publishableKey}\u0000${options.applicationId}\u0000${token ?? `aff=${code}`}`;
  const existing = captureRequests.get(requestKey);
  if (existing) return existing;
  if (!token) {
    if (!code) return Promise.resolve(false);
    const last = lastVisit(options.applicationId);
    if (last && isSameVisit(code, last, url)) return Promise.resolve(last.code === code);
    const visit = captureOldCode(target, options, code, requestKey).then((kept) => {
      // An answer holds for as long as the page is open.
      if (kept === null) captureRequests.delete(requestKey);
      return kept === true;
    });
    captureRequests.set(requestKey, visit);
    return visit;
  }
  const captureId = getCaptureId();
  const capture = fetch(target.href, {
    method: "POST",
    redirect: "error",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      "x-commish-capture-id": captureId,
      "x-commish-publishable-key": options.publishableKey,
    },
    body: JSON.stringify({ token, applicationId: options.applicationId }),
  })
    .then((response) => {
      if (!response.ok) return false;
      const currentUrl = new URL(window.location.href);
      if (currentUrl.searchParams.get("commish_ref") === token) {
        currentUrl.searchParams.delete("commish_ref");
        window.history.replaceState(window.history.state, "", currentUrl);
      }
      // A new link won over the old one beside it, or over the one that came before.
      if (code || lastVisit(options.applicationId)) rememberVisit(options.applicationId, code);
      return true;
    })
    .catch(() => false);
  captureRequests.set(requestKey, capture);
  void capture.finally(() => captureRequests.delete(requestKey));
  return capture;
}
