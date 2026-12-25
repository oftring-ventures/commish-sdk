import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const next = fileURLToPath(new URL("../../packages/next/node_modules/next", import.meta.url));

export const appFiles = {
  "tsconfig.json": "{}\n",
  "pnpm-lock.yaml": "",
  "app/layout.tsx": `export const metadata = { title: "Driftnote | Notes that last" };

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
  "app/page.tsx": "export default function Home() {\n  return <h1>Driftnote</h1>;\n}\n",
  "app/(auth)/sign-up/page.tsx":
    "export default function SignUp() {\n  return <h1>Sign up</h1>;\n}\n",
  "app/settings/page.tsx": `export default async function Settings() {
  return (
    <main>
      <h1>Settings</h1>
    </main>
  );
}
`,
  "lib/auth.ts": `import { betterAuth } from "better-auth";

export const auth = betterAuth({
  emailAndPassword: { enabled: true },
});
`,
  "app/api/auth/[...all]/route.ts":
    'import { auth } from "../../../../lib/auth";\n\nexport const GET = auth.handler;\n',
  "lib/stripe.ts": `import Stripe from "stripe";

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
`,
  "app/api/stripe/route.ts": `import { stripe } from "../../../lib/stripe";

export async function POST(request: Request) {
  const body = await request.text();
  const signature = request.headers.get("stripe-signature")!;
  let event;
  try {
    event = stripe.webhooks.constructEvent(body, signature, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch {
    return new Response("Bad signature", { status: 400 });
  }
  return Response.json({ received: true });
}
`,
  "app/pricing/actions.ts": `"use server";

import { stripe } from "../../lib/stripe";

export async function subscribe() {
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    line_items: [{ price: "price_1", quantity: 1 }],
  });
  return session.url;
}
`,
};
const manifest = {
  name: "driftnote",
  private: true,
  scripts: { dev: "next dev" },
  dependencies: { "better-auth": "1.7.31", next: "16.4.6", stripe: "23.4.0" },
};

/** A small app on disk. A file given as null is left out. */
export function referralsApp(t, { files = {}, dependencies = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "commish-referrals-app-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  const own = { ...manifest, dependencies: { ...manifest.dependencies, ...dependencies } };
  for (const [name, version] of Object.entries(own.dependencies))
    if (version === null) delete own.dependencies[name];
  write("package.json", `${JSON.stringify(own, null, 2)}\n`);
  mkdirSync(join(root, "node_modules"));
  symlinkSync(next, join(root, "node_modules/next"));
  for (const [path, body] of Object.entries({ ...appFiles, ...files }))
    if (body !== null) write(path, body);
  return { root, write, read: (path) => readFileSync(join(root, path), "utf8") };
}

/** Stands in for the package manager: records what it is asked, and adds a stub. */
export function fakeInstaller(app, { code = 0, part = "referrals" } = {}) {
  const runs = [];
  const launch = (command, args) => {
    runs.push([command, ...args]);
    if (code === 0) {
      app.write(`node_modules/@commish/sdk/dist/${part}.js`, "");
      const own = JSON.parse(app.read("package.json"));
      own.dependencies["@commish/sdk"] = "0.0.0";
      app.write("package.json", `${JSON.stringify(own, null, 2)}\n`);
    }
    const child = new EventEmitter();
    setImmediate(() => child.emit("exit", code));
    return child;
  };
  return { launch, runs };
}
