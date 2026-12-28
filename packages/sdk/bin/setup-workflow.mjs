import { setTimeout as delay } from "node:timers/promises";
import { setupApp } from "./setup-app.mjs";
import { authorizeSetup, openSetupBrowser } from "./setup-authorization.mjs";
import { setupIntent } from "./setup-intent.mjs";
import { proposeSetupOnboarding, storeSetupOnboarding } from "./setup-onboarding.mjs";
import { openSetupProgress } from "./setup-progress.mjs";
import { provisionSetup } from "./setup-provisioning.mjs";

const retryable = [
  "service_unavailable",
  "verification_unavailable",
  "challenge_mismatch",
  "origin_not_public",
  "rate_limited",
];
const reauthorize = [
  "setup_expired",
  "recent_auth_required",
  "mfa_required",
  "authorization_required",
];
export async function runSetup(
  root,
  config,
  options,
  {
    authorize = authorizeSetup,
    progress = openSetupProgress,
    provision = provisionSetup,
    app = setupApp,
    onboarding: grants = { propose: proposeSetupOnboarding, store: storeSetupOnboarding },
    openBrowser = openSetupBrowser,
    notify = () => {},
    now = Date.now,
    signal,
    sleep = (ms) => delay(ms, undefined, { signal }),
  } = {},
) {
  const journal = progress(root, config, { appUrl: options.appUrl });
  const savedWorkspace = journal.read("workspace");
  const operations = [
    "workspace.read",
    "application.write",
    ...(config.app ? [] : ["destination.write"]),
    "program.write",
    "terms.write",
    ...(config.app ? [] : ["credential.write"]),
    "readiness.read",
    ...(config.webhook ? ["webhook.write"] : []),
    ...(config.stripe === "connect" ? ["stripe.connect"] : []),
  ];
  const request = {
      mode: config.mode,
      operations,
      setupIntent: setupIntent(config),
      workspaceRequest: savedWorkspace
        ? { kind: "existing", id: savedWorkspace.id }
        : config.workspace,
    },
    flags = { appUrl: options.appUrl, noOpen: options.noOpen, notify, signal, openBrowser };
  // Test setup asks for onboarding access in the same approval, so the work
  // that outlasts the ten-minute session needs no second one.
  let proposal =
    config.mode === "test" && options.onboarding !== false
      ? grants.propose({ app: Boolean(config.app) })
      : null;
  let session,
    onboarding = null;
  try {
    let authorized;
    try {
      authorized = await authorize(
        proposal ? { ...request, onboarding: proposal.request } : request,
        flags,
      );
    } catch (error) {
      // A server without the single consent rejects the field: provision as
      // before. A request the server refuses for another reason fails again.
      // An app is set up with that access, so without it there is no before.
      if (!proposal || config.app || error?.message !== "invalid_request" || signal?.aborted)
        throw error;
      proposal = null;
      notify({ status: "onboarding_unavailable" });
      authorized = await authorize(request, flags);
    }
    session = authorized.session;
    if (signal?.aborted) throw new Error("setup_interrupted");
    onboarding =
      proposal && authorized.onboarding
        ? await grants.store(root, proposal, {
            workspaceId: authorized.receipt.workspaceId,
            appUrl: options.appUrl,
            signal,
          })
        : null;
    if (signal?.aborted) throw new Error("setup_interrupted");
    const provisionResources = () =>
      provision(root, config, journal, session, authorized.receipt, {
        signal,
        appUrl: options.appUrl,
      });
    if (config.app) {
      if (!onboarding?.authorizationFile)
        throw new Error(onboarding?.code ?? "authorization_required");
      let readinessCheckedAt = null;
      const result = await app(
        root,
        config,
        {
          workspaceId: authorized.receipt.workspaceId,
          authFile: onboarding.authorizationFile,
          progress: journal,
          provision: async () => {
            const provisioned = await provisionResources();
            readinessCheckedAt = new Date(now()).toISOString();
            return provisioned;
          },
          renew: options.newRevenueCatValue === true,
          waitSeconds: options.waitSeconds,
        },
        { notify, now, sleep, signal },
      );
      return {
        ...result,
        onboarding,
        readinessCheckedAt,
        resume: "rerun_same_command",
      };
    }
    const { readinessInput, ...provisioned } = await provisionResources();
    if (signal?.aborted) throw new Error("setup_interrupted");
    const result = { ...provisioned, onboarding };
    result.readinessCheckedAt = new Date(now()).toISOString();
    // Resources and credential files exist from here on, whatever still waits.
    notify({
      status: "provisioned",
      mode: result.mode,
      workspaceId: result.workspaceId,
      applicationId: result.applicationId,
      programId: result.programId,
      credentialsFile: result.credentialsFile,
      webhookFile: result.webhookFile,
    });
    const needsStripe = () =>
      config.stripe === "connect" && result.readiness.stripeStatus !== "connected";
    let refreshPending = false;
    const pending = () => result.proof !== null || needsStripe() || refreshPending;
    if (result.proof) notify({ status: "publish_required", ...result.proof });
    // The Stripe page needs only the signed-in workspace owner, so its link
    // outlives this session. Repeat it in the final receipt while Stripe is
    // still unconnected: a caller that reads stdout only after the command
    // exits never saw the stderr event.
    let stripeUrl = null;
    const browserActions = () =>
      needsStripe() && stripeUrl
        ? { browserActions: [{ action: "connect_stripe", url: stripeUrl }] }
        : {};
    if (needsStripe()) {
      const handoff = await session.stripeHandoff({ flow: "setup" }),
        url = new URL(handoff.path, options.appUrl).href;
      stripeUrl = url;
      if (signal?.aborted) throw new Error("setup_interrupted");
      notify({
        status: "browser_action_required",
        action: "connect_stripe",
        url,
        mode: result.mode,
      });
      if (!options.noOpen && !(await openBrowser(url)))
        notify({ status: "browser_unavailable", url });
    }
    const deadline = Math.min(
      now() + options.waitSeconds * 1000,
      Date.parse(authorized.receipt.expiresAt) - 1000,
    );
    // A successful poll is silent, so each stage is announced once as it is
    // reached: a caller following stderr can tell a finished step from a wait.
    let stripeWaitAnnounced = false;
    while (pending() && now() < deadline) {
      if (signal?.aborted) throw new Error("setup_interrupted");
      await sleep(Math.min(2000, deadline - now()));
      try {
        if (result.proof) {
          await session.verifyDestination({
            applicationId: result.applicationId,
            origin: config.destination.origin,
          });
          result.proof = null;
          refreshPending = true;
          notify({ status: "destination_verified", origin: config.destination.origin });
        }
        const awaitedStripe = needsStripe();
        result.readiness = await session.readReadiness(readinessInput);
        if (result.readiness.program.applicationId !== result.applicationId)
          throw new Error("setup_config_conflict");
        result.readinessCheckedAt = new Date(now()).toISOString();
        refreshPending = false;
        if (awaitedStripe && !needsStripe())
          notify({ status: "stripe_connected", mode: result.mode });
        else if (needsStripe() && !result.proof && !stripeWaitAnnounced) {
          stripeWaitAnnounced = true;
          notify({ status: "waiting", code: "stripe_not_connected" });
        }
      } catch (error) {
        if (reauthorize.includes(error?.message)) {
          return {
            ...result,
            ...browserActions(),
            status: "action_required",
            code: "reauthorization_required",
            resume: "rerun_same_command",
          };
        }
        if (!retryable.includes(error?.message)) throw error;
        notify({ status: "waiting", code: error.message });
        if (error.message === "rate_limited")
          await sleep(Math.max(0, Math.min(60_000, deadline - now())));
      }
    }
    if (signal?.aborted) throw new Error("setup_interrupted");
    return {
      ...result,
      ...browserActions(),
      status: pending() ? "action_required" : "configured",
      resume: "rerun_same_command",
    };
  } catch (error) {
    const failure =
      signal?.aborted || error?.name === "AbortError" ? new Error("setup_interrupted") : error;
    // A stored grant outlives the failure; name it so it can be used or revoked.
    const stored = onboarding ?? error?.onboarding;
    if (stored && typeof failure === "object" && failure !== null) failure.onboarding = stored;
    throw failure;
  } finally {
    await session?.revoke().catch(() => {});
  }
}
