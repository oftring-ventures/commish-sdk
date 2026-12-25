import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const sdk = fileURLToPath(new URL("../../packages/sdk", import.meta.url));
// Development dependencies are one exact version each here, and this needs several of
// one package. So a test asks the registry for them, and takes only these bytes.
export const stripeVersions = {
  "17.7.0":
    "aT2BU9KkizY9SATf14WhhYVv2uOapBWX0OFWF4xvcj1mPaNotlSc2CsxpS4DS46ZueSppmCF5BX1sNYBtwBvfw==",
  "20.4.1":
    "axCguHItc8Sxt0HC6aSkdVRPffjYPV7EQqZRb2GkIa8FzWDycE7nHJM19C6xAIynH1Qp1/BHiopSi96jGBxT0w==",
  "21.0.0":
    "VlQ1QhjQAhmCgY3g3BgfZFLo8AkJw1r9zTrG4hdjSDX2AcwS5sPz4eHJG0zfzCO8zO/md0Xe+zrkxRqg604ZWA==",
  "22.6.2":
    "PwRE2scocvXqDKPiskMa5vRJEAEkq46W69XyUYmAwrNSLr675lQnfqLwnsndAWizwgihOWw/irLmoFRo3ez7ew==",
  "23.4.0":
    "9TCSxe0M1pQheiq1CwF0at7AOLZn3FWQma5KOk3k239jNZRMbknTsMeNPQO2xCxXEzDAoYn9LNznScfroZq91A==",
};
/** One version's archive, or null when the registry can't be reached. */
async function archive(version) {
  let bytes;
  try {
    const url = `https://registry.npmjs.org/stripe/-/stripe-${version}.tgz`;
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) return null;
    bytes = Buffer.from(await response.arrayBuffer());
  } catch {
    return null;
  }
  const digest = createHash("sha512").update(bytes).digest("base64");
  if (digest !== stripeVersions[version]) throw new Error(`stripe ${version} isn’t the known one`);
  return bytes;
}

/**
 * Compiles these files, strictly, beside one real version of Stripe's package and
 * both built packages. Answers what the compiler said, or null without a network.
 */
export async function compileWithStripe(t, version, files) {
  const bytes = await archive(version);
  if (!bytes) return null;
  const root = mkdtempSync(join(tmpdir(), "commish-stripe-types-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  write("stripe.tgz", bytes);
  mkdirSync(join(root, "node_modules/stripe"), { recursive: true });
  execFileSync("tar", [
    "-xzf",
    join(root, "stripe.tgz"),
    "-C",
    join(root, "node_modules/stripe"),
    "--strip-components=1",
  ]);
  for (const name of ["sdk", "next"]) {
    const source = fileURLToPath(new URL(`../../packages/${name}`, import.meta.url));
    for (const path of ["package.json", "dist"])
      cpSync(join(source, path), join(root, "node_modules/@commish", name, path), {
        recursive: true,
      });
  }
  mkdirSync(join(root, "node_modules/@types"));
  symlinkSync(join(sdk, "node_modules/@types/node"), join(root, "node_modules/@types/node"));
  for (const [path, body] of Object.entries(files)) write(path, body);
  write(
    "tsconfig.json",
    JSON.stringify({
      include: ["*.ts"],
      compilerOptions: {
        strict: true,
        noEmit: true,
        module: "ESNext",
        moduleResolution: "Bundler",
        target: "ES2022",
        lib: ["ES2022", "DOM"],
        types: ["node"],
        skipLibCheck: true,
      },
    }),
  );
  try {
    execFileSync(
      process.execPath,
      [join(sdk, "node_modules/typescript/bin/tsc"), "-p", root, "--pretty", "false"],
      { encoding: "utf8" },
    );
    return "";
  } catch (error) {
    return error.stdout;
  }
}

/** Checkout fields as apps write them. `wrap` puts its argument in the call under test. */
export function checkoutUses(version, wrap) {
  const major = Number.parseInt(version, 10);
  return `declare const stripe: Stripe;
declare const customer: string | undefined;
export const short = async () =>
  (await stripe.checkout.sessions.create(${wrap(`{
    mode: "subscription",
    line_items: [{ price: "price_1", quantity: 1 }],
    success_url: "https://example.com",
  }`)})).url;
export const long = async () =>
  stripe.checkout.sessions.create(${wrap(`{
    mode: "subscription",
    ui_mode: "${major >= 21 ? "embedded_page" : "embedded"}",
    payment_method_types: ["card", "link"],
    billing_address_collection: "required",
    line_items: [
      {
        price_data: {
          currency: "usd",
          product: "prod_1",
          recurring: { interval: "month" },
          ${major >= 22 ? 'unit_amount_decimal: Stripe.Decimal.from("5")' : "unit_amount: 5"},
        },
        quantity: 1,
      },
    ],
    subscription_data: {
      trial_period_days: 7,
      trial_settings: { end_behavior: { missing_payment_method: "cancel" } },
    },
    custom_fields: [{ key: "k", type: "text", label: { type: "custom", custom: "Team" } }],
    ...(customer ? { customer, customer_update: { address: "auto" } } : {}),
  }`)}, { idempotencyKey: "k" });
export const given = async (fields: Stripe.Checkout.SessionCreateParams) =>
  stripe.checkout.sessions.create(${wrap("fields")});
export const listed = async (prices: string[]) =>
  stripe.checkout.sessions.create(${wrap(
    '{ mode: "subscription", line_items: prices.map((price) => ({ price, quantity: 1 })) }',
  )});
`;
}
