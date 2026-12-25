import { editBody, uses } from "./referrals-edits.mjs";
import { checkedFiles, marksIn } from "./referrals-project.mjs";
import { withoutTypes } from "./referrals-source.mjs";
import { fillInMarker, specifier, template } from "./referrals-templates.mjs";

// What “commish add passes” puts into a project: three files, and one line in its layout.
export const passMarker = "Added by “commish add passes”";

/** How each kind of sign-in says who is there. */
const signedIn = {
  clerk: {
    imports: ['import { auth } from "@clerk/nextjs/server";'],
    lines: ["const { userId } = await auth();", "return userId;"],
  },
  "better-auth": {
    imports: ['import { headers } from "next/headers";', 'import { auth } from "__AUTH__";'],
    lines: [
      "const session = await auth.api.getSession({ headers: await headers() });",
      "return session?.user.id ?? null;",
    ],
  },
  supabase: {
    imports: ['import { createClient } from "__AUTH__";'],
    lines: [
      "const supabase = await createClient();",
      "const { data } = await supabase.auth.getUser();",
      "return data.user?.id ?? null;",
    ],
  },
};
const unknown = {
  imports: [],
  lines: [
    `// ${fillInMarker}  Return your own ID for whoever is signed in, then delete this line.`,
    "return null;",
  ],
};

const signUpLine = (path) => {
  const line = `const signUpPath: string = ${JSON.stringify(path)};`;
  const todo = `// ${fillInMarker}  Put the page where people sign up here, then delete this line.`;
  return path === "/" ? `${todo}\n${line}` : line;
};

/** The files, ready to write. `code`, `app` and `auth` say how this project is built. */
export function passFiles({ typescript, code, app, signUpPath, auth }, parse) {
  const lib = `${code}lib/passes.ts`;
  const { imports, lines } = signedIn[auth?.kind] ?? unknown;
  const sdk = 'from "@commish/sdk/passes";\n';
  return [
    [
      lib,
      template("passes.ts")
        .replace(sdk, () => sdk + imports.map((line) => `${line}\n`).join(""))
        .replace("__SIGNED_IN__;", () => lines.join("\n  ")),
    ],
    [`${app}/api/pass/route.ts`, template("pass-route.ts")],
    [`${code}components/pass-arrival.tsx`, template("pass-arrival.tsx")],
  ].map(([path, source]) => {
    const body = source
      .replaceAll("__PASSES__", specifier(path, lib))
      .replaceAll("__AUTH__", auth?.path ? specifier(path, auth.path) : "")
      .replace(/^const signUpPath.*$/m, () => signUpLine(signUpPath));
    if (typescript) return { path, body };
    return { path: path.replace(/\.ts(x?)$/, ".js$1"), body: withoutTypes(body, parse) };
  });
}

/**
 * What gets added, with its files, the edits to code that exists, and what only the
 * developer can do. Read again after a change, it answers what is left.
 */
export function planPasses(project) {
  const files = checkedFiles(project, passFiles(project, project.parse), passMarker);
  const [lib, , component] = files.map(({ path }) => path);
  const own = project.paths.includes(lib) ? project.source(lib) : null;
  // Not there yet. Then what this command doesn't know counts as still to be written.
  const marked = own
    ? marksIn(own)
    : new Set(["givePass", ...(project.auth ? [] : ["signedInCustomer"])]);
  const shown = project.paths.includes(component) ? project.source(component)?.code : null;
  const noSignUp = shown ? shown.includes(fillInMarker) : project.signUpPath === "/";
  const step = (id, title, file) => ({ id, title, file, edits: [], missing: [] });

  const key = step("key", "Your app’s key", ".env.local");
  const arrival = step("arrival", "Where people arrive with a pass", project.layout.path);
  const elsewhere = project
    .running(/\bPassArrival\b/)
    .find(({ path, program }) => path !== component && uses(program, "PassArrival"));
  if (elsewhere) arrival.file = elsewhere.path;
  else {
    const { path, code } = project.layout;
    const answer = editBody({
      ...project.layout,
      parse: project.parse,
      name: "PassArrival",
      component,
    });
    if (answer.status === "changed") arrival.edits.push({ path, before: code, after: answer.code });
    else
      arrival.missing.push({
        file: path,
        instruction: `In ${path}, add <PassArrival /> inside <body>, after what it holds now.`,
        snippet: `import { PassArrival } from "${specifier(path, component)}";\n\n<PassArrival />`,
      });
  }
  if (noSignUp)
    arrival.missing.push({
      file: component,
      instruction: `In ${component}, put the page where people sign up in signUpPath, then delete the “${fillInMarker}” line. Someone new goes there with their pass.`,
      snippet: 'const signUpPath: string = "/sign-up";',
    });
  const customer = step("customer", "Who is signed in", lib);
  if (marked.has("signedInCustomer"))
    customer.missing.push({
      file: lib,
      instruction: `In ${lib}, make signedInCustomer() return your own ID for whoever is signed in, then delete the “${fillInMarker}” line.`,
      snippet: "return session?.user.id ?? null;",
    });
  const gift = step("gift", "Giving them what it says", lib);
  if (marked.has("givePass"))
    gift.missing.push({
      file: lib,
      instruction: `In ${lib}, make givePass() give the customer what the pass says, then delete the “${fillInMarker}” line and the one below it. It can be called twice for one pass, so save pass.id in the same step.`,
      snippet: "await db.plans.give({ customerId, passId: pass.id, until: pass.until });",
    });
  return { appName: project.appName, files, steps: [key, arrival, customer, gift] };
}
