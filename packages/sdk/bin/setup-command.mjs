import { parseSetupArguments, setupFlags } from "./setup-arguments.mjs";
import { planSetup } from "./setup-plan.mjs";
import { runSetup } from "./setup-workflow.mjs";

const codes = new Set([
  "invalid_arguments",
  "invalid_setup_config",
  "invalid_app_url",
  "invalid_response",
  "invalid_request",
  "service_unavailable",
  "rate_limited",
  "access_denied",
  "mfa_required",
  "recent_auth_required",
  "authorization_required",
  "live_access_required",
  "setup_expired",
  "setup_conflict",
  "setup_not_found",
  "setup_interrupted",
  "setup_config_conflict",
  "setup_file_missing",
  "setup_file_conflict",
  "setup_file_unavailable",
  "invalid_setup_file",
  "invalid_setup_progress",
  "unsafe_file_path",
  "unsafe_file_permissions",
  "unsupported_file_safety",
  "setup_git_unavailable",
  "setup_state_tracked",
  "setup_state_not_ignored",
  "setup_credential_missing",
  "setup_credential_conflict",
  "challenge_mismatch",
  "origin_not_public",
  "verification_unavailable",
  // An app product's own steps run through management access.
  "app_not_found",
  "app_address_invalid",
  "app_store_unavailable",
  "application_app_locked",
  "checkout_kind_locked",
  "revenuecat_value_changed",
  "workspace_live_access_required",
  "workspace_closing",
  "scope_denied",
  "conflict",
  "busy",
]);
const guidance = (code, inApp) =>
  (inApp && code === "access_denied"
    ? "A workspace owner or admin must approve. An app is set up with the onboarding access that the approval includes."
    : null) ??
  {
    setup_expired: "Run the same command to authorize again and resume.",
    recent_auth_required: "Verify your authenticator again, then rerun the same command.",
    mfa_required: "Add an authenticator in Commish, then rerun the same command.",
    setup_config_conflict:
      "Use the original setup configuration; inspect .commish/setup before starting a separate setup.",
    setup_file_conflict:
      "An existing file differs. Preserve it and resolve the conflict before retrying.",
    setup_credential_missing:
      "Restore the recorded credential file or revoke the existing key before starting separate setup.",
    live_access_required:
      "Complete the workspace's existing LIVE eligibility steps before retrying.",
    access_denied:
      "A workspace owner or admin must approve. To ask for setup without onboarding access, rerun with --no-onboarding.",
    service_unavailable:
      "Retry the same command; saved resources and credential material will be reused.",
    app_not_found:
      "The App Store has no iPhone app at app.address. Correct the address in the configuration, make sure that the app is released, then rerun the same command.",
    app_address_invalid:
      "Set app.address to the address of the app's App Store page, then rerun the same command.",
    app_store_unavailable: "The App Store didn't answer. Rerun the same command in a minute.",
    application_app_locked:
      "A Live offer is published for the app on record. Set up a second product for the other app, in a folder of its own.",
    checkout_kind_locked:
      "An offer of this product is published, so how its customers pay can't change. Set up a second product for the app, in a folder of its own.",
    revenuecat_value_changed:
      "Someone else set the RevenueCat value a moment ago. Rerun without --new-revenuecat-value, which would stop theirs.",
    workspace_live_access_required:
      "Live sales rest on this, so setup can't change it. Another app needs a second product, in a folder of its own. A person makes a new RevenueCat value in the dashboard.",
    busy: "Other work in the workspace is in the way. Rerun the same command in a minute.",
  }[code] ??
  "Review the setup configuration and rerun the same command.";
// Every status the progress stream carries, in the order a run reaches them.
// waiting repeats while a check fails; each other stage is reported once.
export const setupProgressEvents = [
  "authorization_required",
  "browser_unavailable",
  "onboarding_unavailable",
  "authorized",
  "provisioned",
  "publish_required",
  "browser_action_required",
  "waiting",
  "destination_verified",
  "stripe_connected",
  "revenuecat_connected",
];
// What a person does in RevenueCat, and where the value for it is. The value
// itself is never printed.
const revenueCatText = (item) =>
  `In RevenueCat (${item.url}), open Integrations, then Webhooks, and add a webhook.\n` +
  `Webhook URL: ${item.webhookUrl}\n` +
  (item.authorizationHeaderFile
    ? `Authorization header value: the line in ${item.authorizationHeaderFile}\n`
    : "Authorization header value: this business made one before, and it is not in this folder. Use that one. If it is lost, rerun with --new-revenuecat-value, which stops the old one at once.\n") +
  "Then send RevenueCat's test event.";
function progressText(event) {
  if (event.status === "authorization_required")
    return (
      `Authorize at ${event.approvalUrl}\nConfirm pairing code ${event.pairingCode}.` +
      (event.onboarding
        ? `\nThis approval also grants Test onboarding access for up to ${Math.round(event.onboarding.expiresIn / 3600)} hours.`
        : "")
    );
  if (event.status === "onboarding_unavailable")
    return "Setup could not request onboarding access; continuing without it.";
  if (event.status === "authorized")
    return `Authorized ${event.mode.toUpperCase()} workspace ${event.workspaceId}.`;
  if (event.status === "provisioned" && event.appKey)
    return `Provisioned ${event.mode.toUpperCase()} application ${event.applicationId} and program ${event.programId}. App key: ${event.appKey}`;
  if (event.status === "provisioned")
    return `Provisioned ${event.mode.toUpperCase()} application ${event.applicationId} and program ${event.programId}. Credentials file: ${event.credentialsFile}`;
  if (event.status === "publish_required")
    return `Publish ${event.path} at ${event.url}. Waiting for verification.`;
  if (event.status === "destination_verified") return `Verified ${event.origin}.`;
  if (event.status === "stripe_connected") return `Stripe ${event.mode.toUpperCase()} connected.`;
  if (event.status === "revenuecat_connected") return "RevenueCat connected.";
  if (event.status === "browser_action_required" && event.action === "connect_revenuecat")
    return revenueCatText(event);
  if (event.status === "browser_action_required")
    return `Connect Stripe ${event.mode.toUpperCase()} at ${event.url}.`;
  if (event.status === "browser_unavailable")
    return `Open ${event.approvalUrl ?? event.url} to continue.`;
  return `Waiting for setup${event.code ? ` (${event.code})` : ""}…`;
}
// Only an authorized grant is offered for use; anything else is checked first.
function onboardingText(onboarding) {
  if (!onboarding.authorizationFile)
    return `Onboarding access could not be stored (${onboarding.code}); continuing without it.\n`;
  const file = onboarding.authorizationFile;
  return (
    `Onboarding access (${onboarding.status}): ${file}\n` +
    (onboarding.status === "authorized"
      ? "Use it with commish manage and commish doctor (--auth-file) instead of approving again.\n"
      : `Check it with commish auth status --auth-file ${file} --mode test before using it.\n`)
  );
}
// The receipt names the stored file and its state; nothing else of the grant.
const onboardingReceipt = (value) =>
  value && typeof value === "object"
    ? Object.fromEntries(
        ["authorizationFile", "scopes", "status", "expiresAt", "code"]
          .filter((name) => value[name] !== undefined)
          .map((name) => [name, value[name]]),
      )
    : null;
function resultText(result) {
  if (result.status === "plan")
    return (
      `Setup plan (${result.configuration.status}). No files or services changed.\n` +
      `Framework: ${result.repository.framework}; package manager: ${result.repository.packageManager}.\n` +
      `Repository checks: ${result.repository.warnings.join(", ") || "no warnings"}. Adapter: ${result.repository.adapter}.\n` +
      `Missing inputs: ${result.configuration.missingInputs.map((input) => input.field).join(", ") || "none"}.\n` +
      `Invalid fields: ${result.configuration.invalidFields.join(", ") || "none"}.\n` +
      result.configuration.alternatives
        .map(
          (other) =>
            `Instead of ${other.insteadOf.join(" and ")}: ${other.field}, ${other.when}.\n`,
        )
        .join("") +
      `Next steps: ${result.nextSteps.join(", ")}.\nBrowser authorization and integration acceptance remain required.`
    );
  if (result.status === "help")
    return (
      "commish setup [options]\n\n" +
      setupFlags.join("\n") +
      "\n\nReads commish.setup.json by default. Program, terms, webhook and participant consent are explicit business inputs.\nTEST is the default. --plan inspects local configuration and repository metadata without network requests or writes.\nA product whose customers pay in its iPhone app through RevenueCat has app.address, the address of its App Store page, instead of destination and stripe. It is set up in TEST and goes LIVE in the dashboard. --new-revenuecat-value replaces a value that this folder doesn't hold; the old one stops working at once.\n--no-open prints browser handoffs; --wait sets a 0–600 second provisioning wait.\nTEST approval also grants onboarding access (up to one day, Test only) for commish manage and commish doctor; --no-onboarding declines it.\nWith --json, progress goes to stderr and one final receipt goes to stdout.\nProgress reports each stage once (authorized, provisioned, publish_required, browser_action_required, destination_verified, stripe_connected, revenuecat_connected); waiting repeats while a check fails."
    );
  if (["input_required", "invalid_config"].includes(result.status))
    return `Setup ${result.status.replaceAll("_", " ")}: ${result.fields.join(", ")}.\nProvide these in commish.setup.json or explicit flags; see commish setup --help.`;
  if (result.status === "error")
    return (
      `Setup failed: ${result.code}. ${result.guidance}` +
      (result.onboarding
        ? `\n${onboardingText(result.onboarding)}` +
          (result.onboarding.authorizationFile
            ? `Revoke it with commish auth revoke --auth-file ${result.onboarding.authorizationFile} --mode test if it is not needed.`
            : "")
        : "")
    );
  return (
    `Setup ${result.status.replaceAll("_", " ")} (${result.mode.toUpperCase()}).\nWorkspace: ${result.workspaceId}\nApplication: ${result.applicationId}\nProgram: ${result.programId}\n` +
    (result.app
      ? `App: ${result.app.name} (${result.app.bundleId})\nApp key, for CommishKit in the app: ${result.app.appKey}\n`
      : `Credentials file: ${result.credentialsFile}\n`) +
    (result.webhookFile ? `Webhook secret file: ${result.webhookFile}\n` : "") +
    (result.onboarding ? onboardingText(result.onboarding) : "") +
    (result.browserActions ?? [])
      .map((item) =>
        item.action === "connect_revenuecat"
          ? `${revenueCatText(item)}\n`
          : `Open in the browser (${item.action.replaceAll("_", " ")}): ${item.url}\n`,
      )
      .join("") +
    `Remaining steps: ${result.readiness.actions.join(", ") || "complete integration acceptance"}.\nIntegration remains unverified. ` +
    (result.app ? "Run commish status for the next step, or r" : "R") +
    "erun this command to resume."
  );
}
export async function runSetupCommand(
  args,
  {
    root = process.cwd(),
    execute = runSetup,
    out = (value) => console.log(value),
    diagnostic = (value) => console.error(value),
    signals = process,
  } = {},
) {
  const controller = new AbortController(),
    stop = () => controller.abort();
  const json = args.includes("--json");
  let inApp = false;
  const finish = (result) => out(json ? JSON.stringify(result) : resultText(result));
  // once: a second signal is no longer intercepted and ends the process immediately.
  signals.once("SIGINT", stop);
  signals.once("SIGTERM", stop);
  try {
    const parsed = parseSetupArguments(root, args);
    if (parsed.kind === "help") {
      finish({
        status: "help",
        flags: parsed.flags,
        progressEvents: setupProgressEvents,
        integrationVerified: false,
      });
      return 0;
    }
    if (parsed.options?.plan) {
      finish(planSetup(root, parsed));
      return parsed.kind === "ready" ? 0 : 2;
    }
    if (parsed.kind !== "ready") {
      finish({ status: parsed.kind, fields: parsed.fields, integrationVerified: false });
      return 2;
    }
    inApp = Boolean(parsed.config.app);
    const result = await execute(root, parsed.config, parsed.options, {
      signal: controller.signal,
      notify: (event) => diagnostic(json ? JSON.stringify(event) : progressText(event)),
    });
    finish(result);
    return result.status === "configured" ? 0 : 2;
  } catch (error) {
    const code = controller.signal.aborted
      ? "setup_interrupted"
      : codes.has(error?.message)
        ? error.message
        : "service_unavailable";
    const onboarding = onboardingReceipt(error?.onboarding);
    finish({
      status: "error",
      code,
      guidance: guidance(code, inApp),
      ...(onboarding ? { onboarding } : {}),
      integrationVerified: false,
    });
    return code === "setup_interrupted" ? 130 : 1;
  } finally {
    signals.removeListener("SIGINT", stop);
    signals.removeListener("SIGTERM", stop);
  }
}
