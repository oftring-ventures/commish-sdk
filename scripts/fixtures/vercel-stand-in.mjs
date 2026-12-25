// Stands in for Vercel's command-line tool, and never talks to a network. It knows the
// few commands this SDK uses, as Vercel's documentation and the tool's own help describe
// them, and refuses everything else. Its account is a JSON file: VERCEL_STAND_IN.
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const file = process.env.VERCEL_STAND_IN;
const account = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const end = (code, output = "") => {
  process.stdout.write(output);
  process.exit(code);
};
const flags = args.filter((arg) => arg.startsWith("--"));
const [command, ...rest] = args.filter((arg) => !arg.startsWith("--"));

/** Like the real one: the first piece that arrives within half a second, or nothing. */
const readValue = () =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(""), 500);
    process.stdin.once("data", (chunk) => {
      clearTimeout(timer);
      resolve(String(chunk).replace(/\r?\n$/, ""));
    });
  });
const input = command === "env" ? await readValue() : "";
// Of what it was started with, only what a test asks about: the rest can be private.
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name, value]) => /^(?:VERCEL|NOW)_(?:ORG|PROJECT)_ID$/.test(name) || /cm_\w+_rk_/.test(value),
  ),
);
appendFileSync(`${file}.log`, `${JSON.stringify({ args, cwd: process.cwd(), env, input })}\n`);
const failure = account.failures?.find((item) => args.join(" ").includes(item));
// The real one prints what went wrong, and anything could be in it.
if (failure) end(1, `\u001b[2J\u001b]0;owned\u0007Error: ${input}\n`);

if (flags.includes("--version")) end(0, `${account.version}\n`);
if (!account.signedIn) end(1, "Error: No existing credentials found.\n");
if (command === "whoami") end(0, "mina\n");
const newer = Number(account.version.split(".")[0]) > 64;
const found = (id, team) =>
  account.projects.find((item) => item.id === id && (!team || item.accountId === team));

if (command === "api") {
  const url = new URL(rest[0], "http://vercel");
  const [, id, part] = /^\/v\d+\/projects\/([^/]+)(?:\/(env|domains))?$/.exec(url.pathname) ?? [];
  const project = found(id, url.searchParams.get("teamId"));
  if (!project) end(1, '{"error":{"code":"not_found"}}\n');
  const { envs, domains, ...plain } = project;
  if (part === "env") end(0, JSON.stringify({ envs }));
  if (part === "domains") end(0, JSON.stringify({ domains, pagination: { count: 1 } }));
  end(0, JSON.stringify(plain));
}
if (command === "env" && rest[0] === "add") {
  const project = found(process.env.VERCEL_PROJECT_ID, process.env.VERCEL_ORG_ID);
  // Newer versions name the environment with an option.
  const target = newer
    ? flags.includes("--environment") && rest[2]
    : !flags.includes("--environment") && rest[2];
  if (!project || !input || target !== "production") end(1);
  const known = project.envs.find((item) => item.key === rest[1] && item.target.includes(target));
  if (known && !flags.includes("--force")) end(1, "already been added\n");
  const type =
    flags.includes("--sensitive") && !account.ignoresSensitive ? "sensitive" : "encrypted";
  if (known) Object.assign(known, { value: input, type });
  else project.envs.push({ key: rest[1], value: input, type, target: [target] });
  // In one step: another command at the same moment reads the old account or the new one.
  writeFileSync(`${file}.${process.pid}`, JSON.stringify(account));
  renameSync(`${file}.${process.pid}`, file);
  end(0, "Added\n");
}
end(1, `Unknown command: ${args.join(" ")}\n`);
