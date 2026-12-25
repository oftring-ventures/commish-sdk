import { parseSetupConfig } from "./setup-config.mjs";
import { writeSetupFile } from "./setup-files.mjs";
import { persistSetupWebhookSecret, provisionSetupCredential } from "./setup-secrets.mjs";

// Readiness asks for a credential by ID; this one names none.
const unissued = "key_cli_setup_unissued";
// Resume from immutable resource identities; each server command rechecks the
// current grant. Replays never replace customized resources or local files.
export async function provisionSetup(
  root,
  input,
  progress,
  session,
  authorization,
  { signal, appUrl } = {},
) {
  const active = () => {
    if (signal?.aborted) throw new Error("setup_interrupted");
  };
  active();
  const parsed = parseSetupConfig(input);
  if (parsed.kind !== "ready") throw new Error("invalid_setup_config");
  const config = parsed.config;
  if (
    authorization?.status !== "authorized" ||
    authorization.mode !== config.mode ||
    !/^wrk_[A-Za-z0-9_-]{12,}$/.test(authorization.workspaceId ?? "") ||
    (config.workspace?.kind === "existing" && config.workspace.id !== authorization.workspaceId)
  )
    throw new Error("authorization_required");
  progress.save("workspace", { id: authorization.workspaceId });
  let application = progress.read("application");
  if (!application) {
    active();
    const receipt = await session.createApplication(config.application);
    application = { id: receipt.application.id };
    progress.save("application", application);
  }
  active();
  let proof = null;
  if (config.app) progress.save("checkout", { kind: "app" });
  else {
    const destinationInput = { applicationId: application.id, origin: config.destination.origin };
    const registered = await session.registerDestination(destinationInput);
    active();
    if (registered.destination.status === "pending") {
      writeSetupFile(
        root,
        config.destination.proofFile,
        `${registered.destination.challenge.value}\n`,
      );
      try {
        active();
        await session.verifyDestination(destinationInput);
      } catch (error) {
        if (
          !["challenge_mismatch", "verification_unavailable", "origin_not_public"].includes(
            error?.message,
          )
        )
          throw error;
        proof = {
          path: config.destination.proofFile,
          url: `${config.destination.origin}/.well-known/commish-verification.txt`,
          code: error.message,
        };
      }
    }
  }
  active();
  let program = progress.read("program");
  if (!program) {
    const receipt = await session.createProgram({
      ...config.program,
      applicationId: application.id,
    });
    program = { id: receipt.program.id };
    progress.save("program", program);
  } else {
    const current = await session.readReadiness({
      programId: program.id,
      credentialId: progress.read("credential")?.id ?? unissued,
    });
    if (current.program.applicationId !== application.id) throw new Error("setup_config_conflict");
  }
  active();
  const terms = await session.createTerms({ ...config.terms, programId: program.id });
  active();
  // An app carries its app key and has no server to call from, so it gets no
  // credential: a secret key nobody uses is one more to lose.
  const credentials = config.app
    ? null
    : await provisionSetupCredential(root, progress, session, {
        mode: config.mode,
        applicationId: application.id,
        programId: program.id,
        // The deployment setup ran against; the credential file names its API.
        ...(appUrl ? { appUrl } : {}),
      });
  active();
  let webhook = null;
  if (config.webhook) {
    const input = { ...config.webhook, idempotencyKey: progress.idempotencyKey("webhook") };
    const receipt = await session.createWebhook(input);
    progress.save("webhook", { id: receipt.endpoint.id });
    active();
    webhook = await persistSetupWebhookSecret(root, progress, session, {
      mode: config.mode,
      endpointId: receipt.endpoint.id,
      input,
    });
  }
  const readinessInput = {
    programId: program.id,
    credentialId: credentials?.credentialId ?? unissued,
    ...(webhook ? { webhookId: webhook.endpointId } : {}),
  };
  active();
  let readiness = await session.readReadiness(readinessInput);
  active();
  if (readiness.program.applicationId !== application.id) throw new Error("setup_config_conflict");
  // What readiness says about a credential and a website's checkout is not
  // about an app.
  if (config.app)
    readiness = {
      ...readiness,
      credentialActive: null,
      testEvidence: null,
      actions: readiness.actions.filter((action) => action !== "replace_revoked_credential"),
    };
  return {
    status: "configured",
    mode: config.mode,
    workspaceId: authorization.workspaceId,
    applicationId: application.id,
    programId: program.id,
    termVersion: terms.term.version,
    effectiveAt: terms.term.effectiveAt,
    // The configured return window, or the server's default when none was
    // chosen; null when the server does not report one.
    returnWindowDays: terms.term.returnWindowDays ?? null,
    credentialsFile: credentials?.path ?? null,
    webhookFile: webhook?.path ?? null,
    proof,
    readiness,
    readinessInput,
    integrationVerified: false,
  };
}
