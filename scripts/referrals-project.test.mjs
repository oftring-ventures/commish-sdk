import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  addressOf,
  everyValue,
  parseEnvironment,
  planReferrals,
  readProject,
} from "../packages/sdk/bin/referrals-project.mjs";
import { appFiles, referralsApp } from "./fixtures/referrals-app.mjs";

const planFor = (app, options) => {
  const project = readProject(app.root, options);
  return { project, plan: planReferrals(project) };
};
const files = (plan) => plan.steps.map((step) => step.file);
const left = (plan) =>
  plan.steps.flatMap((step) => step.missing.map((todo) => [step.id, todo.file]));
const stops = (app, code) =>
  assert.throws(
    () => planFor(app),
    (error) => error.message === code,
    code,
  );

test("a common app is recognised whole", (t) => {
  const { project, plan } = planFor(referralsApp(t));
  assert.equal(plan.appName, "Driftnote");
  assert.equal(project.signUpPath, "/sign-up");
  assert.deepEqual(files(plan), [
    ".env.local",
    "app/settings/page.tsx",
    "app/i/[code]/page.tsx",
    "lib/auth.ts",
    "app/api/stripe/route.ts",
  ]);
  assert.deepEqual(left(plan), []);
  assert.deepEqual(
    plan.steps.flatMap((step) => step.edits.map((edit) => edit.path)),
    ["app/settings/page.tsx", "lib/auth.ts", "app/api/stripe/route.ts", "app/pricing/actions.ts"],
  );
  const payments = plan.steps.at(-1);
  assert.equal(payments.address, "/api/stripe");
  assert.equal(payments.secretName, "STRIPE_WEBHOOK_SECRET");
});

test("src, JavaScript, route groups, Clerk and an older theme are recognised too", (t) => {
  const app = referralsApp(t, {
    dependencies: { "better-auth": null, "@clerk/nextjs": "7.0.0" },
    files: {
      ...Object.fromEntries(Object.keys(appFiles).map((path) => [path, null])),
      "package-lock.json": "{}",
      "src/app/(site)/layout.js":
        "export default function L({ children }) {\n  return <ClerkProvider><html><body>{children}</body></html></ClerkProvider>;\n}\n",
      "src/app/(site)/globals.css": ":root { --card: 0 0% 100%; }",
    },
  });
  const { project, plan } = planFor(app, { name: "  Mina’s   notes " });
  assert.equal(plan.appName, "Mina’s notes");
  assert.equal(project.signUpPath, "/");
  assert.equal(project.colours, "numbers");
  assert.deepEqual(files(plan), [
    ".env.local",
    "src/app/(site)/invite/page.jsx",
    "src/app/(site)/i/[code]/page.jsx",
    "src/app/(site)/layout.js",
    null,
  ]);
  assert(plan.files.some(({ path }) => path === "src/components/referrals/referral-join.jsx"));
  assert.deepEqual(left(plan), [
    ["payments", null],
    ["payments", null],
  ]);
});

test("Supabase’s routes are read, and one we don’t know is left to the developer", (t) => {
  const route = (test) => `import { createClient } from "@/lib/supabase/server";
export async function GET() {
  const supabase = await createClient();
  const { error } = await supabase.auth.exchangeCodeForSession("code");
  if (${test}) {
    return Response.redirect("/");
  }
}
`;
  const { plan } = planFor(
    referralsApp(t, {
      dependencies: { "better-auth": null, "@supabase/ssr": "1.0.0" },
      files: {
        "lib/auth.ts": null,
        "lib/supabase/server.ts": "export async function createClient() {}\n",
        "app/auth/callback/route.ts": route("!error"),
        "app/auth/confirm/route.ts": route("error === null"),
      },
    }),
  );
  const signups = plan.steps[3];
  assert.deepEqual(
    signups.edits.map(({ path }) => path),
    ["app/auth/callback/route.ts"],
  );
  assert.deepEqual(
    signups.missing.map(({ file }) => file),
    ["app/auth/confirm/route.ts"],
  );
});

test("unknown code gets instructions, and counts as done once the calls are there", (t) => {
  const app = referralsApp(t, {
    dependencies: { "better-auth": null },
    files: { "lib/auth.ts": null, "app/api/stripe/route.ts": null, "app/pricing/actions.ts": null },
  });
  const { plan } = planFor(app);
  assert.deepEqual(left(plan), [
    ["widget", "lib/referrals.ts"],
    ["signups", null],
    ["payments", null],
    ["payments", null],
  ]);
  for (const todo of plan.steps.flatMap((step) => step.missing)) {
    assert(todo.instruction.length > 20);
    assert(todo.snippet.length > 20);
  }
  for (const { path, body } of plan.files)
    app.write(path, body.replace(/ {2}\/\/ commish:fill-in.*\n/, ""));
  // Our own files call friendJoined too, which says nothing about this app’s sign-up.
  assert.deepEqual(left(planFor(app).plan), [
    ["signups", null],
    ["payments", null],
    ["payments", null],
  ]);
  app.write("server/people.ts", "export async function add(user) { await friendJoined(user); }\n");
  app.write("server/money.ts", "referralPayment(event, stripe); // withReferral(later)\n");
  assert.deepEqual(left(planFor(app).plan), [["payments", null]]);
  app.write("server/buy.ts", "await buy(await withReferral(fields, stripe));\n");
  assert.deepEqual(left(planFor(app).plan), []);
});

test("Supabase’s secret key is used by name, and only where the project has one", (t) => {
  const url = "NEXT_PUBLIC_SUPABASE_URL=https://x.example.test\n";
  const js = { "@supabase/supabase-js": "2.0.0" };
  for (const [saved, dependencies, used] of [
    [`${url}SUPABASE_SECRET_KEY=sb_secret_value\n`, js, "SUPABASE_SECRET_KEY"],
    [`${url}SUPABASE_SERVICE_ROLE_KEY=ey.value\n`, js, "SUPABASE_SERVICE_ROLE_KEY"],
    [`${url}SUPABASE_SECRET_KEY=\n`, js, null],
    ["SUPABASE_SECRET_KEY=sb_secret_value\n", js, null],
    [`${url}SUPABASE_SECRET_KEY=sb_secret_value\n`, {}, null],
  ]) {
    const app = referralsApp(t, {
      dependencies: { "better-auth": null, "@supabase/ssr": "1.0.0", ...dependencies },
      files: { "lib/auth.ts": null, "lib/supabase/server.ts": "", ".env.local": saved },
    });
    const { body } = planFor(app).plan.files[0];
    assert.equal(/process\.env\.(SUPABASE_\w*KEY)/.exec(body)?.[1] ?? null, used);
    const [asked] = /export async function personInStripe[\s\S]*?\n}\n/.exec(body);
    assert.equal(asked.includes("commish:fill-in"), !used);
    assert.equal(body.includes('"@supabase/supabase-js"'), Boolean(used));
    assert.doesNotMatch(body, /sb_secret_value|ey\.value|undefined__/);
  }
});

test("each kind of reward asks only for the function it needs", (t) => {
  const own = referralsApp(t);
  const strange = referralsApp(t, {
    dependencies: { "better-auth": null },
    files: { "lib/auth.ts": null },
  });
  for (const app of [own, strange])
    for (const { path, body } of planFor(app).plan.files) app.write(path, body);
  const asked = (app, reward) =>
    planReferrals(readProject(app.root), reward)
      .steps[4].missing.filter(({ file }) => file === "lib/referrals.ts")
      .map(({ instruction }) => /make (\w+)\(\)/.exec(instruction)[1]);
  for (const kind of ["months", "dollars"]) {
    assert.deepEqual(asked(own, kind), []);
    assert.deepEqual(asked(strange, kind), ["personInStripe"]);
  }
  for (const kind of ["credits", "gigabytes", "seats", "other"])
    for (const app of [own, strange])
      assert.deepEqual(asked(app, kind), ["giveReward", "rewardGiven"]);
  assert.deepEqual(asked(own, null), []);
  // One written function counts, wherever it was moved to.
  own.write(
    "lib/referrals.ts",
    own
      .read("lib/referrals.ts")
      .replace(
        /export async function giveReward[\s\S]*?\n}\n/,
        'export { giveReward } from "./give";\n',
      ),
  );
  assert.deepEqual(asked(own, "credits"), ["rewardGiven"]);
});

test("payments are only ticked when a reward can really be given", (t) => {
  const lib = "lib/referrals.ts";
  const app = referralsApp(t);
  for (const { path, body } of planFor(app).plan.files) app.write(path, body);
  const written = app.read(lib).replace(/ {2}\/\/ commish:fill-in.*\n.*\n/g, "  return true;\n");
  /** What is still asked about our file, each by the name it is about. */
  const asked = (body, reward) => {
    app.write(lib, body);
    return planReferrals(readProject(app.root), reward)
      .steps[4].missing.filter(({ file }) => file === lib)
      .map(({ instruction }) => /, (?:make|pass) (\w+)|do what each/.exec(instruction))
      .map(([all, name]) => name ?? all);
  };
  const options = /createReferrals\(\{[^}]*\}\)/;
  assert.deepEqual(asked(written, "months"), []);
  assert.deepEqual(asked(written, "credits"), []);
  // A file from before rewards were given had neither the options nor the functions.
  const bare = written
    .replace(options, "createReferrals()")
    .replace(/export async function (?:personInStripe|giveReward|rewardGiven)[\s\S]*?\n}\n/g, "");
  assert.doesNotMatch(bare, /function giveReward/);
  assert.deepEqual(asked(bare, "months"), ["findPerson"]);
  assert.deepEqual(asked(bare, "credits"), ["giveReward", "rewardGiven"]);
  // Functions that nobody passes on are never called.
  assert.deepEqual(asked(written.replace(options, "createReferrals()"), "dollars"), ["findPerson"]);
  assert.deepEqual(
    asked(written.replace(options, "createReferrals({ ...shared, giveReward })"), "seats"),
    ["rewardGiven"],
  );
  // What the options are can't be told then, so the instruction says where they have to be.
  const inside = "createReferrals({ findPerson: personInStripe, giveReward, rewardGiven })";
  assert.deepEqual(asked(written.replace(options, inside), "credits"), []);
  for (const typed of ["satisfies ReferralsOptions", "as ReferralsOptions"])
    assert.deepEqual(
      asked(written.replace(options, inside.replace(" })", ` } ${typed})`)), "credits"),
      [],
      typed,
    );
  for (const hidden of ["createReferrals(options)", "createReferrals({ ...options })"]) {
    assert.deepEqual(asked(written.replace(options, hidden), "months"), ["findPerson"]);
    const [{ instruction }] = planReferrals(readProject(app.root), "months").steps[4].missing;
    assert.match(instruction, /Write it inside the call itself: in a variable or behind “...”/);
  }
  const mark = "  // commish:fill-in  Write this.\n  return false;\n";
  const arrow = `export const giveReward = async () => {\n${mark}};\n`;
  const own = written.replace(/export async function giveReward[\s\S]*?\n}\n/, arrow);
  assert.deepEqual(asked(own, "credits"), ["giveReward"]);
  // What months don't use may stay as it came, but no other mark may.
  assert.deepEqual(asked(own, "months"), []);
  for (const other of [
    `const lookUp = async () => {\n${mark}};\n`,
    `export default function () {\n${mark}}\n`,
    "// commish:fill-in  Something else.\n",
  ])
    assert.deepEqual(asked(`${written}\n${other}`, "months"), ["do what each"], other);
});

test("a call that keeps the Stripe client to itself is asked for it", (t) => {
  const start = (files) => {
    const app = referralsApp(t, { files });
    const { plan } = planFor(app);
    for (const { path, body } of plan.files) app.write(path, body);
    for (const { path, after } of plan.steps[4].edits) app.write(path, after);
    return app;
  };
  const left = (app) => planFor(app).plan.steps[4].missing;
  const hook = "app/api/stripe/route.ts";
  const pricing = "app/pricing/actions.ts";
  const empty = ["", ", undefined", ", null", ", void 0", ", undefined as never", ", null!"];
  const holding = [", stripe", ", getStripe()", ", undefined ?? stripe", "...rest"];
  for (const [name, inApp, first] of [
    ["referralPayment", hook, "event"],
    ["withReferral", pricing, '{ mode: "subscription" }'],
  ]) {
    const called = new RegExp(`${name}\\((event|\\{[^}]*\\}[^}]*\\}), \\w+\\)`);
    const app = start({});
    const body = app.read(inApp);
    assert.match(body, called);
    assert.deepEqual(left(app), []);
    // The app has no place of its own for the call, so one in a worker will do.
    const worker = "worker/jobs.ts";
    const away = start({ [inApp]: null });
    assert.deepEqual(
      left(away).map(({ file }) => file),
      [null],
    );
    for (const [seconds, asks] of [
      [empty, true],
      [holding, false],
    ])
      for (const second of seconds) {
        const call = `${name}(${second === "...rest" ? "" : first}${second})`;
        app.write(inApp, body.replace(called, call));
        away.write(worker, `export const job = async (event, stripe, rest) => ${call};\n`);
        for (const [one, path] of [
          [app, inApp],
          [away, worker],
        ]) {
          const todos = left(one);
          assert.deepEqual(
            todos.map(({ file }) => file),
            asks ? [path] : [],
            call,
          );
          if (!asks) continue;
          assert.match(
            todos[0].instruction,
            new RegExp(`pass your Stripe client to ${name} as its second argument. Without it, `),
          );
          assert.match(todos[0].snippet, new RegExp(`${name}\\(\\w+, stripe\\);$`));
        }
      }
    // What a worker does is nothing to an app that makes the call itself.
    app.write(inApp, body);
    app.write(worker, `export const job = (event) => ${name}(${first});\n`);
    assert.deepEqual(left(app), []);
  }
});

test("every instruction, followed as it is printed, ticks its step", (t) => {
  const auth =
    'import { betterAuth } from "better-auth";\nexport const auth = betterAuth(options);\n';
  const hook = `export async function POST(request) {\n  return handle(stripe.webhooks.constructEvent(a, b, c));\n}\n`;
  const buy = `export async function buy(id) {\n  return stripe.checkout.sessions.create({ mode: "subscription" }, { idempotencyKey: id });\n}\n`;
  const confirm = `export async function GET() {\n  await supabase.auth.exchangeCodeForSession(code);\n}\n`;
  const plain = "export default ({ children }) => <html><body>{children}</body></html>;\n";
  const none = { "lib/auth.ts": null };
  const unknown = { dependencies: { "better-auth": null }, files: none };
  for (const [what, options, elsewhere, reward] of [
    ["credit in Stripe", unknown, false, "months"],
    ["a reward of the app’s own", unknown, false, "credits"],
    [
      "nothing known",
      {
        dependencies: { "better-auth": null },
        files: { ...none, "app/api/stripe/route.ts": null, "app/pricing/actions.ts": null },
      },
    ],
    ["Better Auth", { files: { "lib/auth.ts": auth } }],
    ["Better Auth, in a file of its own", { files: { "lib/auth.ts": auth } }, true],
    [
      "Clerk",
      {
        dependencies: { "better-auth": null, "@clerk/nextjs": "7.0.0" },
        files: { ...none, "app/layout.tsx": plain },
      },
    ],
    [
      "Clerk’s provider in another file",
      {
        dependencies: { "better-auth": null, "@clerk/nextjs": "7.0.0" },
        files: { ...none, "app/layout.tsx": plain },
      },
      true,
    ],
    [
      "Supabase",
      {
        dependencies: { "better-auth": null, "@supabase/ssr": "1.0.0" },
        files: { ...none, "lib/supabase/server.ts": "", "app/auth/confirm/route.ts": confirm },
      },
    ],
    ["a webhook", { files: { "app/api/stripe/route.ts": hook } }],
    ["a webhook that hands over", { files: { "app/api/stripe/route.ts": hook } }, true],
    ["a checkout with a key", { files: { "app/pricing/actions.ts": buy } }],
  ]) {
    const app = referralsApp(t, options);
    for (const { path, body } of planFor(app).plan.files) app.write(path, body);
    const planned = () => planReferrals(readProject(app.root), reward);
    const todos = planned().steps.flatMap((step) => step.missing);
    assert(todos.length, what);
    if (what.endsWith("key")) assert.match(todos[0].instruction, /differ between two clicks/);
    for (const [i, todo] of todos.entries()) {
      if (todo.file === "lib/referrals.ts") {
        const name = /make (\w+)\(\)/.exec(todo.instruction)[1];
        const own = new RegExp(`(function ${name}\\([^\\n]*\\n).*commish:fill-in.*\\n.*\\n`);
        const body = app.read(todo.file);
        assert.match(body, own, name);
        app.write(
          todo.file,
          body.replace(own, (_, start) => `${start}  ${todo.snippet}\n`),
        );
        continue;
      }
      const [imported, call] = todo.snippet.split("\n\n");
      const inJsx = call.startsWith("<");
      const line = inJsx
        ? `export const Followed = () => <div>${call}</div>;`
        : `export async function followed(user, event, stripe) {\n  ${call.replace(" … ", " ")}\n}`;
      // Where there’s no file to name, the developer picks one their app runs.
      const own = todo.file === null || elsewhere;
      const path = own ? `server/followed-${i}.tsx` : todo.file;
      if (own) app.write(`app/follow-${i}/page.tsx`, `import "../../server/followed-${i}";\n`);
      // The checkout that is there gets wrapped. A second one beside it would leave it as it was.
      const wrapped = /^ *return stripe\.checkout.*$/m;
      const before = own ? "" : app.read(todo.file);
      app.write(
        path,
        wrapped.test(before)
          ? `${imported}\n${before.replace(wrapped, () => call.replace(" … ", " "))}`
          : `${imported}\n${before}${line}\n`,
      );
    }
    assert.deepEqual(left(planned()), [], what);
  }
});

test("a settings page that can’t take the widget leaves it a page of its own", (t) => {
  for (const page of [
    `"use client";\nexport default function S() { return <main>a</main>; }\n`,
    null,
  ]) {
    const { plan } = planFor(referralsApp(t, { files: { "app/settings/page.tsx": page } }));
    assert.equal(plan.steps[1].file, "app/invite/page.tsx");
    assert.deepEqual(plan.steps[1].edits, []);
  }
  const two = referralsApp(t, {
    files: { "app/team/settings/page.tsx": appFiles["app/settings/page.tsx"] },
  });
  assert.equal(planFor(two).plan.steps[1].file, "app/invite/page.tsx");
});

test("projects this can’t work in stop with a reason", (t) => {
  const none = referralsApp(t);
  rmSync(join(none.root, "package.json"));
  stops(none, "project_not_found");
  stops(referralsApp(t, { dependencies: { next: null } }), "unsupported_framework");
  const old = referralsApp(t);
  rmSync(join(old.root, "node_modules/next"));
  stops(old, "dependencies_missing");
  old.write("node_modules/next/package.json", '{"version":"14.2.0"}');
  stops(old, "unsupported_next_version");
  // A report that runs after the response needs 15.1.
  for (const [version, code] of [
    ["15.0.7", "unsupported_next_version"],
    ["15.1.0", "dependencies_missing"], // Fine, and this stand-in has no parser.
  ]) {
    const app = referralsApp(t);
    rmSync(join(app.root, "node_modules/next"));
    app.write("node_modules/next/package.json", JSON.stringify({ version }));
    stops(app, code);
  }
  const pages = referralsApp(t);
  rmSync(join(pages.root, "app"), { recursive: true });
  stops(pages, "app_router_missing");
  stops(referralsApp(t, { files: { "app/layout.tsx": null } }), "root_layout_missing");
  for (const key of ["basePath", '"basePath"', '["basePath"]'])
    stops(
      referralsApp(t, { files: { "next.config.ts": `export default { ${key}: "/docs" };\n` } }),
      "base_path_unsupported",
    );
  stops(referralsApp(t, { files: { "package.json": "{" } }), "invalid_package_json");
});

test("files in the way stop everything, links included", (t) => {
  stops(referralsApp(t, { files: { "lib/referrals.ts": "export {};\n" } }), "file_conflict");
  stops(
    referralsApp(t, { files: { "app/i/[slug]/page.tsx": "export default () => null;\n" } }),
    "file_conflict",
  );
  const linked = referralsApp(t);
  mkdirSync(join(linked.root, "components/referrals"), { recursive: true });
  writeFileSync(join(linked.root, "elsewhere"), "Added by “commish add referrals”");
  symlinkSync(join(linked.root, "elsewhere"), join(linked.root, "components/referrals/words.ts"));
  stops(linked, "linked_path");
});

test("an address that is taken stops everything, however its file is laid out", (t) => {
  const page = "export default () => null;\n";
  const own = { "app/settings/page.tsx": null };
  const add = (path, files = {}) => {
    const app = referralsApp(t, { files: { ...files, [path]: page } });
    return () => planFor(app);
  };
  for (const [path, files] of [
    ["app/(marketing)/invite/page.tsx", own],
    ["app/invite/page.js", own],
    ["app/invite/[[...rest]]/page.tsx", own],
    ["pages/invite.tsx", own],
    ["src/pages/invite/index.jsx", own],
    ["app/(marketing)/i/[slug]/page.tsx"],
    ["app/i/[...all]/page.tsx"],
    ["app/(marketing)/i/[code]/page.tsx"],
    ["app/i/[user]/posts/page.tsx"],
    ["pages/i/[code].tsx"],
  ])
    assert.throws(add(path, files), (error) => {
      assert.equal(error.message, "file_conflict", path);
      assert.deepEqual(error.detail.files, [path]);
      return true;
    });
  // Next.js picks the exact address before any of these, and /invite isn’t added
  // where the settings page takes the widget.
  for (const [path, files] of [
    ["app/[slug]/page.tsx", own],
    ["app/[...all]/page.tsx", own],
    ["app/i/about/page.tsx"],
    ["app/(marketing)/invite/page.tsx"],
    ["pages/api/invite.ts", own],
  ])
    add(path, files)();
});

test("links and files where a folder has to be are named before anything is written", (t) => {
  for (const [path, link] of [
    ["components/referrals/widget.tsx", "components"],
    [".env.local", ".env.local"],
    [".commish/state.json", ".commish"],
  ]) {
    const app = referralsApp(t);
    app.write(`shared/${path}`, "");
    symlinkSync(join(app.root, "shared", link), join(app.root, link));
    assert.throws(
      () => planFor(app),
      (error) => error.message === "linked_path" && error.detail.path === link,
    );
  }
  stops(referralsApp(t, { files: { components: "" } }), "file_conflict");
});

test("only code the app runs is edited, and the rest gets the instruction", (t) => {
  const edited = (app) =>
    planFor(app).plan.steps.flatMap((step) => step.edits.map((edit) => edit.path));
  const hook = appFiles["app/api/stripe/route.ts"].replace("../../../lib/stripe", "stripe");
  const buy = appFiles["app/pricing/actions.ts"].replace("../../lib/stripe", "stripe");
  const elsewhere = [
    "supabase/functions/pay",
    "scripts",
    "tests",
    "packages/other/src",
    "lib/unused",
    "lib/__tests__",
  ];
  const none = { "app/api/stripe/route.ts": null, "app/pricing/actions.ts": null };
  const app = referralsApp(t, {
    files: {
      ...none,
      "app/api/auth/[...all]/route.ts": null,
      "packages/other/package.json": "{}",
      ...Object.fromEntries(
        elsewhere.flatMap((folder) => [
          [`${folder}/hook.ts`, hook],
          [`${folder}/buy.ts`, buy],
        ]),
      ),
    },
  });
  assert.deepEqual(edited(app), ["app/settings/page.tsx"]);
  assert.deepEqual(left(planFor(app).plan), [
    ["widget", "lib/referrals.ts"],
    ["signups", null],
    ["payments", null],
    ["payments", null],
  ]);
  // Being imported by a page isn’t enough for a test or another package.
  app.write(
    "app/odd/page.ts",
    `import "../../packages/other/src/buy";\nimport "../../supabase/functions/pay/buy";\nimport "../../lib/__tests__/buy";\n`,
  );
  assert.deepEqual(edited(app), ["app/settings/page.tsx"]);

  // Each way an app can lead to a file of its own.
  for (const [line, more] of [
    ['import { buy } from "../../server/pay/buy";'],
    ['import { buy } from "../../server/pay/buy.js";'],
    ['export * from "../../server/pay";', { "server/pay/index.ts": 'export * from "./buy";\n' }],
    ['const buy = () => import("../../server/pay/buy");'],
    ['const buy = require("../../server/pay/buy");'],
    [
      'import { buy } from "@/server/pay/buy";',
      {
        "tsconfig.json":
          '{\n  // ours\n  "compilerOptions": { "paths": { "@/*": ["./*"], }, },\n}\n',
      },
    ],
    [
      'import { buy } from "~pay";',
      {
        "tsconfig.json": '{ "extends": "./config/base" }',
        "config/base.json":
          '{ "compilerOptions": { "baseUrl": "..", "paths": { "~pay": ["server/pay/buy"] } } }',
      },
    ],
    [
      'import { buy } from "server/pay/buy";',
      { "tsconfig.json": '{ "compilerOptions": { "baseUrl": "." } }' },
    ],
  ]) {
    const files = { ...none, ...more, "server/pay/buy.ts": buy, "app/buy/actions.ts": `${line}\n` };
    assert(edited(referralsApp(t, { files })).includes("server/pay/buy.ts"), line);
  }
  // The most specific short name wins, wherever it stands in the list.
  const names = (paths) => JSON.stringify({ compilerOptions: { baseUrl: ".", paths } });
  for (const paths of [
    { "@/*": ["src/*"], "@/pay/*": ["pay/*"] },
    { "@/pay/*": ["pay/*"], "@/*": ["src/*"] },
    { "@/pay/*": ["src/pay/*"], "@/pay/buy": ["pay/buy"] },
  ]) {
    const files = {
      ...none,
      "tsconfig.json": names(paths),
      "src/pay/buy.ts": buy,
      "pay/buy.ts": buy,
      "app/buy/actions.ts": 'import { buy } from "@/pay/buy";\n',
    };
    const found = edited(referralsApp(t, { files })).filter((path) => path.endsWith("pay/buy.ts"));
    assert.deepEqual(found, ["pay/buy.ts"], names(paths));
  }
  const types = {
    ...none,
    "server/buy.ts": buy,
    "app/buy/actions.ts": 'import type { Buy } from "../../server/buy";\n',
  };
  assert(!edited(referralsApp(t, { files: types })).includes("server/buy.ts"));
});

test("a layout above a settings page can make it one for nobody in particular", (t) => {
  const layout = "export default ({ children }) => children;\n";
  const widget = (path, line) =>
    planFor(referralsApp(t, { files: { [path]: `${line}\n${layout}` } })).plan.steps[1].file;
  assert.equal(widget("app/settings/layout.tsx", ""), "app/settings/page.tsx");
  assert.equal(widget("app/other/layout.tsx", '"use cache";'), "app/settings/page.tsx");
  assert.equal(widget("app/settings/layout.tsx", '"use cache";'), "app/invite/page.tsx");
  assert.equal(
    widget("app/settings/layout.tsx", 'export const runtime = "edge";'),
    "app/invite/page.tsx",
  );
});

test("a Live key is found in every environment file Next.js reads", (t) => {
  const app = referralsApp(t);
  for (const file of [".env.local", ".env.production", ".env.test.local"])
    app.write(file, `A=${file}\n`);
  // Projects that share one file link it, and Next.js follows the link.
  app.write("shared/env", "A=.env\n");
  symlinkSync(join(app.root, "shared/env"), join(app.root, ".env"));
  assert.deepEqual(
    everyValue(app.root)
      .map(({ value }) => value)
      .sort(),
    [".env", ".env.local", ".env.production", ".env.test.local"],
  );
});

test("a key never goes where Git would pick it up", (t) => {
  const app = referralsApp(t);
  const git = (...args) => assert.equal(spawnSync("git", args, { cwd: app.root }).status, 0);
  git("init", "-q");
  stops(app, "env_file_not_ignored");
  app.write(".gitignore", ".env*\n");
  planFor(app);
  app.write(".env.local", "A=1\n");
  git("add", "-f", ".env.local");
  stops(app, "env_file_tracked");
});

test("addresses and environment files are read the way Next.js reads them", () => {
  assert.equal(addressOf("app/(auth)/sign-up/[[...rest]]/page.tsx", "app"), "/sign-up");
  assert.equal(addressOf("src/app/page.tsx", "src/app"), "/");
  assert.equal(addressOf("app/[team]/settings/page.tsx", "app"), null);
  assert.deepEqual(
    [...parseEnvironment("A=1 # one\nexport B = \"two # 2\"\n#C=3\nD='x'\r\nE=\nA=4\n")],
    [
      ["A", "4"],
      ["B", "two # 2"],
      ["D", "x"],
      ["E", ""],
    ],
  );
});
