import { parseArgs } from "node:util";

export class CliError extends Error {
  constructor(code, detail = {}) {
    super(code);
    this.detail = detail;
  }
}
export const fail = (code) => {
  throw new CliError(code);
};
// Only `commish pass` asks questions on the terminal, and only a person at one. Everywhere
// else, with or without --non-interactive, a required input that was not supplied fails
// here, named in the form it is supplied. Names are fixed text; no supplied value reaches
// the error.
export const missingInput = (missing, code = "missing_input") => {
  throw new CliError(code, { missing });
};
export function argumentsFor(args, strings = [], booleans = [], repeated = []) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      tokens: true,
      options: Object.fromEntries([
        ...strings.map((name) => [name, { type: "string" }]),
        ...booleans.map((name) => [name, { type: "boolean" }]),
        ...repeated.map((name) => [name, { type: "string", multiple: true }]),
      ]),
    });
  } catch {
    fail("invalid_arguments");
  }
  const names = parsed.tokens
    .filter((t) => t.kind === "option" && !repeated.includes(t.name))
    .map((t) => t.name);
  if (new Set(names).size !== names.length) fail("invalid_arguments");
  return parsed;
}
export function apiUrl(value, path = "/api/v1") {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail("invalid_api_url");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname.replace(/\/$/, "") !== path ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
    )
  )
    fail("invalid_api_url");
  return url.href.replace(/\/$/, "");
}
const safeCodes = new Set([
  "invalid_request",
  "invalid_api_key",
  "unauthorized",
  "forbidden",
  "access_denied",
  "not_found",
  "idempotency_key_required",
  "idempotency_conflict",
  "rate_limited",
  "workspace_live_access_required",
  "mode_mismatch",
  "authorization_required",
  "authorization_expired",
  "authorization_revoked",
  "scope_denied",
  "recent_auth_required",
  "application_key_not_supported",
  "program_not_found",
  "service_unavailable",
  "conflict",
  "program_activation_preflight_required",
  "program_not_active",
  "stripe_connection_required",
  "creator_role_required",
  "creator_handle_required",
  "creator_handle_unavailable",
  "challenge_mismatch",
  "origin_not_public",
  "busy",
  "setup_conflict",
  "setup_not_approved",
  "invalid_referral_key",
  "test_only",
  "app_address_invalid",
  "app_not_found",
  "app_store_unavailable",
  "application_app_required",
  "application_app_route_required",
  "application_app_locked",
  "checkout_kind_locked",
  "revenuecat_value_changed",
  "integration_not_ready",
  "workspace_suspended",
  "signed_out",
  "request_conflict",
  "request_decided",
  "pass_not_found",
  "workspace_closing",
  "invalid_pass_key",
  "partner_import_empty",
  "lemon_squeezy_key_refused",
  "lemon_squeezy_test_key",
  "lemon_squeezy_no_store",
  "lemon_squeezy_store_not_found",
  "lemon_squeezy_too_many",
  "lemon_squeezy_busy",
  "lemon_squeezy_unavailable",
  "partner_import_changed",
  "partner_import_nobody_chosen",
  "partner_import_file_held",
  "partner_import_already_confirmed",
  "partner_import_not_sent",
  "partner_import_reminder_early",
  "partner_import_nobody_to_remind",
  "partner_import_already_reminded",
  "program_not_invitable",
  "program_retiring",
  "program_promotion_paused",
]);
export async function requestJson(url, init, fetcher = fetch) {
  let response;
  try {
    response = await fetcher(url, {
      ...init,
      redirect: "error",
      cache: "no-store",
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
    });
  } catch {
    fail(init.signal?.aborted ? "interrupted" : "service_unavailable");
  }
  const rawId = response.headers.get("x-request-id");
  // Keep the server's own request ID format (req_..., platform IDs); never echo anything else.
  const requestId = /^[A-Za-z0-9_.:-]{1,128}$/.test(rawId ?? "") ? rawId : null;
  const retryAfter = /^[0-9]{1,4}$/.test(response.headers.get("retry-after") ?? "")
    ? Number(response.headers.get("retry-after"))
    : undefined;
  const failure = (code) =>
    new CliError(code, {
      httpStatus: response.status,
      requestId,
      retryable: [429, 502, 503, 504].includes(response.status),
      ...(retryAfter === undefined ? {} : { retryAfter }),
    });
  let body;
  try {
    if (!response.body) fail("invalid_response");
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 1_048_576) fail("invalid_response");
      chunks.push(chunk);
    }
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    // A gateway error page is still a server failure: keep its status instead of hiding it.
    if (!response.ok) throw failure("request_failed");
    fail("invalid_response");
  }
  if (!response.ok)
    throw failure(safeCodes.has(body?.error?.code) ? body.error.code : "request_failed");
  if (!body || typeof body !== "object" || Array.isArray(body) || !("data" in body))
    fail("invalid_response");
  return { body, requestId, httpStatus: response.status };
}
const fileCodes = new Set([
  "unsafe_file_path",
  "unsafe_file_permissions",
  "invalid_setup_file",
  "setup_file_conflict",
  "unsupported_file_safety",
  "setup_file_missing",
  "setup_file_unavailable",
  "setup_git_unavailable",
  "setup_state_tracked",
  "setup_state_not_ignored",
]);
export function errorReceipt(error) {
  return {
    version: 1,
    status: "error",
    code:
      error instanceof CliError || fileCodes.has(error?.message)
        ? error.message
        : "service_unavailable",
    ...(error instanceof CliError ? error.detail : {}),
  };
}
