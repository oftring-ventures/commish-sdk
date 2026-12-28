import { isAbsolute } from "node:path";
import {
  setupOrigin,
  validateSetupProgram,
  validateSetupTerms,
  validateSetupWebhook,
} from "./setup-resources.mjs";
import { validateSetupWorkspace } from "./setup-session.mjs";

const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const known = (v, names) => record(v) && Object.keys(v).every((k) => names.includes(k));
const text = (v, max) => typeof v === "string" && v.trim() === v && v.length > 0 && v.length <= max;
const fields = [
  "version",
  "mode",
  "workspace",
  "application",
  "app",
  "destination",
  "program",
  "terms",
  "participantConsent",
  "webhook",
  "stripe",
];
// The App Store ID in the address of an app's page, or null when it is another
// address. People copy it with or without its scheme, and with what follows it.
export const appStoreId = (v) =>
  (text(v, 500) &&
    /^(?:https:\/\/)?(?:apps|itunes)\.apple\.com(?:\/[a-z]{2})?\/app(?:\/[^/\s?#]+)?\/id0*([0-9]{1,20})\/?(?:[?#]\S*)?$/i.exec(
      v,
    )?.[1]) ||
  null;
const path = (v) =>
  text(v, 1024) &&
  !isAbsolute(v) &&
  !v.includes("\\") &&
  !v.includes("\0") &&
  !v.split("/").some((part) => [".git", ".commish"].includes(part.toLowerCase())) &&
  v.split("/").every((part) => part && part !== "." && part !== "..");
const programFields = [
  "name",
  "slug",
  "description",
  "category",
  "visibility",
  "joinPolicy",
  "attributionPolicy",
  "eligibleStripeProductIds",
  "creatorKit",
];
const termFields = [
  "version",
  "commission",
  "recurrence",
  "perSaleCap",
  "returnWindowDays",
  "disclosureText",
  "prohibitedClaims",
  "effectiveAt",
];

// Report only fixed field names, never values or untrusted property names.
// Business choices are validated before authorization or any network request.
export function parseSetupConfig(value) {
  if (!known(value, fields)) return { kind: "invalid_config", fields: ["config"] };
  const missing = [],
    invalid = [];
  const require = (parent, key, field = key) => {
    if (!Object.hasOwn(parent ?? {}, key)) missing.push(field);
  };
  // A product whose customers pay in its iPhone app has no website to verify
  // and no Stripe checkout: `app` stands in for `destination` and `stripe`.
  const inApp = Object.hasOwn(value, "app");
  for (const key of [
    "application",
    ...(inApp ? [] : ["destination"]),
    "program",
    "terms",
    "participantConsent",
    ...(inApp ? [] : ["webhook", "stripe"]),
  ])
    require(value, key);
  if (value.version !== 1) invalid.push("version");
  const mode = value.mode === undefined ? "test" : value.mode;
  // An app goes Live in the dashboard, once its test has passed.
  if (!["test", "live"].includes(mode) || (inApp && mode === "live")) invalid.push("mode");
  if (inApp) {
    if (!known(value.app, ["address"])) invalid.push("app");
    else {
      require(value.app, "address", "app.address");
      if (value.app.address !== undefined && !appStoreId(value.app.address))
        invalid.push("app.address");
    }
    for (const key of ["destination", "stripe"]) if (Object.hasOwn(value, key)) invalid.push(key);
  }
  try {
    validateSetupWorkspace(value.workspace);
  } catch {
    invalid.push("workspace");
  }
  if (
    value.application !== undefined &&
    (!known(value.application, ["name"]) || !text(value.application.name, 100))
  )
    invalid.push("application.name");
  let origin;
  if (value.destination !== undefined && !inApp) {
    if (!known(value.destination, ["origin", "proofFile"])) invalid.push("destination");
    else {
      for (const key of ["origin", "proofFile"])
        require(value.destination, key, `destination.${key}`);
      origin = setupOrigin(value.destination.origin);
      if (value.destination.origin !== undefined && !origin) invalid.push("destination.origin");
      if (value.destination.proofFile !== undefined && !path(value.destination.proofFile))
        invalid.push("destination.proofFile");
    }
  }
  let program, terms;
  if (value.program !== undefined) {
    if (!known(value.program, programFields)) invalid.push("program");
    else {
      for (const key of [
        "name",
        "slug",
        "category",
        ...(inApp ? [] : ["eligibleStripeProductIds"]),
      ])
        require(value.program, key, `program.${key}`);
      program = {
        ...(inApp ? { eligibleStripeProductIds: [] } : {}),
        description: "",
        visibility: "private",
        joinPolicy: "approval",
        attributionPolicy: "last_click",
        creatorKit: { summary: "", talkingPoints: [], assets: [] },
        ...value.program,
      };
      if (!missing.some((f) => f.startsWith("program."))) {
        try {
          validateSetupProgram({ ...program, applicationId: "app_configuration" });
        } catch {
          invalid.push("program");
        }
        // Apple sells the app's products: there are no Stripe ones to choose.
        if (inApp && program.eligibleStripeProductIds?.length)
          invalid.push("program.eligibleStripeProductIds");
      }
    }
  }
  if (value.terms !== undefined) {
    if (!known(value.terms, termFields)) invalid.push("terms");
    else {
      for (const key of ["commission", "recurrence", "perSaleCap", "disclosureText"])
        require(value.terms, key, `terms.${key}`);
      // The return window stays absent when omitted: the server applies its
      // default, and saved progress keeps the fingerprint of the same choices.
      terms = { version: 1, prohibitedClaims: [], ...value.terms };
      if (!missing.some((f) => f.startsWith("terms."))) {
        const valid = (candidate) => {
          try {
            validateSetupTerms({
              effectiveAt: "2000-01-01T00:00:00.000Z",
              ...candidate,
              programId: "prg_configuration",
            });
            return true;
          } catch {
            return false;
          }
        };
        // Name the optional field only when everything else in terms is valid.
        const { returnWindowDays: _, ...others } = terms;
        if (!valid(others)) invalid.push("terms");
        else if (!valid(terms)) invalid.push("terms.returnWindowDays");
      }
    }
  }
  if (value.participantConsent !== undefined && value.participantConsent !== "commish_hosted")
    invalid.push("participantConsent");
  if (value.stripe !== undefined && !inApp && !["connect", "later"].includes(value.stripe))
    invalid.push("stripe");
  if (value.webhook !== undefined && value.webhook !== null) {
    try {
      validateSetupWebhook(value.webhook);
    } catch {
      invalid.push("webhook");
    }
  }
  if (invalid.length)
    return { kind: "invalid_config", fields: invalid, ...(inApp ? { inApp } : {}) };
  if (missing.length)
    return { kind: "input_required", fields: missing, ...(inApp ? { inApp } : {}) };
  return {
    kind: "ready",
    config: structuredClone({
      version: 1,
      mode,
      ...(value.workspace ? { workspace: value.workspace } : {}),
      application: value.application,
      ...(inApp
        ? { app: { address: value.app.address } }
        : { destination: { origin, proofFile: value.destination.proofFile } }),
      program,
      terms,
      participantConsent: value.participantConsent,
      webhook: value.webhook ?? null,
      ...(inApp ? {} : { stripe: value.stripe }),
    }),
  };
}
