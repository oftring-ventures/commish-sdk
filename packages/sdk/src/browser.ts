export type CommishBrowserOptions = {
  publishableKey: string;
  applicationId: string;
  capturePath?: string;
};

const captureRequests = new Map<string, Promise<boolean>>();
const CAPTURE_ID_STORAGE_KEY = "commish_capture_id";
const OLD_CODE_STORAGE_KEY = "commish_old_code";
const HOUR = 3_600_000;
/** The longest an old link's code keeps a caller waiting, as with a click on Buy. */
const WAIT = 2_500;
const oldCodeCaptureIds = new Map<string, string>();
/** Old codes that are still being sent, with the application they are for. */
const sending = new Map<AbortController, string>();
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

type Visit = { code: string | null; at: number };

/** The newest visit this browser kept here that still counts, and the old code it had, if any. */
function lastVisit(applicationId: string): Visit | null {
  try {
    const value = JSON.parse(window.localStorage.getItem(OLD_CODE_STORAGE_KEY) ?? "null");
    return value?.applicationId === applicationId &&
      typeof value.at === "number" &&
      !(Date.parse(value.expiresAt) <= Date.now())
      ? { code: typeof value.code === "string" ? value.code : null, at: value.at }
      : null;
  } catch {
    return null;
  }
}

function rememberVisit(
  applicationId: string,
  visit: { code: string | null; expiresAt: unknown; commishLink?: true },
): void {
  try {
    window.localStorage.setItem(
      OLD_CODE_STORAGE_KEY,
      JSON.stringify({ applicationId, at: Date.now(), ...visit }),
    );
  } catch {
    // Storage is off: the next page with the code is another visit.
  }
}

/** What the business's route answered. A route of its own may answer with nothing to read. */
async function answerIn(
  response: Response,
): Promise<{ captured?: unknown; expiresAt?: unknown } | undefined> {
  try {
    return ((await response.json()) as { data?: { captured?: unknown; expiresAt?: unknown } })
      ?.data;
  } catch {
    return undefined;
  }
}

/** A Commish link was kept: the late answer to an old code must not undo it. */
function stopSending(applicationId: string): void {
  for (const [request, sentFor] of sending) if (sentFor === applicationId) request.abort();
}

/** The same, when the link was opened in another tab. */
function onStorage({ key, newValue }: StorageEvent): void {
  if (key !== OLD_CODE_STORAGE_KEY) return;
  try {
    const visit = JSON.parse(newValue ?? "null");
    if (visit?.commishLink) stopSending(visit.applicationId);
  } catch {
    // Not something this code wrote.
  }
}

/** The answer, or `false` when it takes too long. The request goes on, and may still count. */
function soon(visit: Promise<boolean>): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, WAIT, false);
    void visit.then((kept) => {
      clearTimeout(timer);
      resolve(kept);
    });
  });
}

/**
 * Whether this page with an old code is no new visit. The code stays in the address, because
 * the tool the business is leaving may still read it. So a reload, Back and a link within the
 * website bring it again, though nobody clicked a partner's link: they keep whoever the
 * browser remembers. So does the same code within the hour.
 */
function isSameVisit(code: string, last: Visit, url: URL): boolean {
  // Another tab kept a newer visit since this page was opened.
  if (last.at >= globalThis.performance?.timeOrigin) return true;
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
 * tries again; `false` when no partner earns from the code or a Commish link was kept
 * meanwhile, which is asked once.
 */
async function captureOldCode(
  target: URL,
  options: CommishBrowserOptions,
  code: string,
  requestKey: string,
): Promise<boolean | null> {
  const captureId = oldCodeCaptureIds.get(requestKey) ?? createCaptureId();
  oldCodeCaptureIds.set(requestKey, captureId);
  const request = new AbortController();
  sending.set(request, options.applicationId);
  globalThis.addEventListener?.("storage", onStorage);
  try {
    const response = await fetch(target.href, {
      method: "POST",
      signal: request.signal,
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
    const answer = await answerIn(response);
    if (answer?.captured === false || request.signal.aborted) return false;
    rememberVisit(options.applicationId, { code, expiresAt: answer?.expiresAt });
    return true;
  } catch {
    return request.signal.aborted ? false : null;
  } finally {
    sending.delete(request);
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
  const live = options.publishableKey.startsWith("cm_live_") && url.protocol === "https:";
  const code = live ? oldCodeIn(url) : null;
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
  const keyOf = (link: string) =>
    `${target.href}\u0000${options.publishableKey}\u0000${options.applicationId}\u0000${link}`;
  const codeKey = keyOf(`aff=${code}`);
  if (!token) {
    if (!code) return Promise.resolve(false);
    // An answer holds for as long as the page is open, also that this is no new visit: a
    // partner's link clicked meanwhile in another tab is not undone from here.
    let visit = captureRequests.get(codeKey);
    if (!visit) {
      const last = lastVisit(options.applicationId);
      visit =
        last && isSameVisit(code, last, url)
          ? Promise.resolve(last.code === code)
          : captureOldCode(target, options, code, codeKey).then((kept) => {
              if (kept === null) captureRequests.delete(codeKey);
              return kept === true;
            });
      captureRequests.set(codeKey, visit);
    }
    return soon(visit);
  }
  const requestKey = keyOf(token);
  const existing = captureRequests.get(requestKey);
  if (existing) return existing;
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
    .then(async (response) => {
      if (!response.ok) return false;
      stopSending(options.applicationId);
      const currentUrl = new URL(window.location.href);
      if (currentUrl.searchParams.get("commish_ref") === token) {
        currentUrl.searchParams.delete("commish_ref");
        window.history.replaceState(window.history.state, "", currentUrl);
      }
      // This visit is the newest: an old code still in an address must not undo it.
      if (live) {
        const expiresAt = (await answerIn(response))?.expiresAt;
        rememberVisit(options.applicationId, { code, expiresAt, commishLink: true });
      }
      return true;
    })
    .catch(() => false);
  captureRequests.set(requestKey, capture);
  // The new link wins over the old one beside it, also while its answer is on the way.
  if (code) captureRequests.set(codeKey, capture);
  void capture.then((kept) => {
    captureRequests.delete(requestKey);
    if (!kept && captureRequests.get(codeKey) === capture) captureRequests.delete(codeKey);
  });
  return capture;
}
