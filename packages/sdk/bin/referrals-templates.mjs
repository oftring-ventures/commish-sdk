import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { withoutTypes } from "./referrals-source.mjs";

/** Every file the command writes starts with this, so a later run knows its own. */
export const referralMarker = "Added by “commish add referrals”";
/** On each function a person may have to write, until they have. */
export const fillInMarker = "commish:fill-in";

export const template = (name) =>
  readFileSync(new URL(`../templates/${name}`, import.meta.url), "utf8");
const people = {
  "better-auth": "person-better-auth.ts",
  clerk: "person-clerk.ts",
  supabase: "person-supabase.ts",
};
const personBlock = /\/\/ person:start\n([\s\S]*?)\/\/ person:end\n/;
const stripeBlock = /\/\/ stripe:start\n([\s\S]*?)\/\/ stripe:end\n/;

export function specifier(from, to) {
  const path = posix.relative(posix.dirname(from), to.replace(/\.[jt]sx?$/, ""));
  return path.startsWith(".") ? path : `./${path}`;
}
// The readers of who is signed in and how Stripe knows them, and the imports only they
// need. Supabase shows an address to nobody but a secret key, so without one it's asked.
function withPerson(main, auth) {
  if (!people[auth?.kind]) return main.replace(personBlock, "$1").replace(stripeBlock, "$1");
  const { kind, admin } = auth;
  const source = template(people[kind]);
  const known = kind !== "supabase" || admin;
  const imports = source
    .slice(0, source.indexOf("// person:start"))
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("import ") &&
        !/ from "(?:\.\/referrals|next\/headers|@commish\/sdk\/referrals)"/.test(line) &&
        (known || !line.includes('"@supabase/supabase-js"')),
    );
  return main
    .replace(/(from "@commish\/sdk\/referrals";\n)/, (line) => `${line}${imports.join("\n")}\n`)
    .replace(personBlock, () => personBlock.exec(source)[1])
    .replace(stripeBlock, (_, asked) => (known ? stripeBlock.exec(source)[1] : asked))
    .replaceAll("__SUPABASE_URL__", admin?.url)
    .replaceAll("__SUPABASE_KEY__", admin?.key);
}
// Older shadcn themes keep colours as bare numbers, which only hsl() understands.
const withNumbers = (css) =>
  css.replace(/^( {2}--rw-(?:bg|fg|accent|on|line|page|ink): ).*;$/gm, (line, start) => {
    const names = [...line.matchAll(/var\((--(?!rw-)[a-z-]+)/g)].map((match) => match[1]);
    const fallback = { accent: "--foreground", on: "--background" };
    const extra = fallback[/--rw-([a-z]+)/.exec(line)[1]];
    return `${start}hsl(${[...names, ...(extra ? [extra] : [])].reduceRight(
      (inner, name) => (inner ? `var(${name}, ${inner})` : `var(${name})`),
      "",
    )});`;
  });

/**
 * The files of the widget, ready to write. `layout` says where this app keeps its
 * code: `code` ("" or "src/"), `app` ("app" or "src/app", with a route group if the
 * root layout is in one).
 */
export function referralFiles(
  { typescript, code, app, appName, signUpPath, auth, colours = "values", ownPage = false },
  parse,
) {
  const lib = `${code}lib/referrals.ts`;
  const components = `${code}components/referrals`;
  const wanted = [
    [lib, withPerson(template("referrals.ts"), auth)],
    [`${components}/referrals.tsx`, template("widget.tsx")],
    [`${components}/share-link.tsx`, template("share-link.tsx")],
    [`${components}/words.ts`, template("words.ts")],
    [
      `${components}/referrals.module.css`,
      colours === "numbers"
        ? withNumbers(template("referrals.module.css"))
        : template("referrals.module.css"),
    ],
    [`${app}/i/[code]/page.tsx`, template("invitation-page.tsx")],
    [`${app}/i/[code]/join/route.ts`, template("join-route.ts")],
    [`${components}/remember-link.tsx`, template("remember-link.tsx")],
    ...(auth?.kind === "clerk"
      ? [[`${components}/referral-join.tsx`, template("referral-join.tsx")]]
      : []),
    ...(ownPage ? [[`${app}/invite/page.tsx`, template("invite-page.tsx")]] : []),
  ];
  return wanted.map(([path, source]) => {
    const body = source
      .replaceAll("__REFERRALS__", specifier(path, lib))
      .replaceAll("__COMPONENTS__", specifier(path, components))
      .replaceAll("__AUTH__", auth?.path ? specifier(path, auth.path) : "")
      .replace('"__APP_NAME__"', () => JSON.stringify(appName))
      .replace('"__SIGN_UP_PATH__"', () => JSON.stringify(signUpPath));
    if (typescript || path.endsWith(".css")) return { path, body };
    return { path: path.replace(/\.ts(x?)$/, ".js$1"), body: withoutTypes(body, parse) };
  });
}
