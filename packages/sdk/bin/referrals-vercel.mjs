import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fail } from "./cli-http.mjs";
import { siteOrigin } from "./referrals-checks.mjs";
import { plain } from "./referrals-run.mjs";
import { keyName } from "./referrals-state.mjs";

// Saves one secret with the person's own Vercel command-line tool. It never signs in,
// links, deploys or installs anything, and shows nothing the tool prints as it came.

/** The first version this was checked against. Much older ones deploy a folder called “api”. */
const oldest = [54, 1];
const id = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};
/** This folder and those above it, up to the repository's own. */
export function foldersFrom(root) {
  const folders = [];
  for (let folder = realpathSync(root); ; folder = dirname(folder)) {
    folders.push(folder);
    if (existsSync(join(folder, ".git"))) return folders;
    if (dirname(folder) === folder) return folders.slice(0, 1);
  }
}

/** The project this folder is linked to: its own link, or its part of the repository's. */
export function vercelLink(root) {
  const own = readJson(join(root, ".vercel/project.json"));
  if (own) return id(own.projectId) && id(own.orgId) ? own : null;
  for (const folder of foldersFrom(root)) {
    const repository = readJson(join(folder, ".vercel/repo.json"));
    if (!Array.isArray(repository?.projects)) continue;
    const here = `${relative(folder, realpathSync(root)).split(sep).join("/")}/`;
    const depth = ({ directory = "." }) => (directory === "." ? 0 : String(directory).length);
    const around = repository.projects.filter(
      (project) => project && (!depth(project) || here.startsWith(`${project.directory}/`)),
    );
    const deepest = Math.max(...around.map(depth));
    // Two projects in one folder: only the person knows which one is meant.
    const [match, ...others] = around.filter((project) => depth(project) === deepest);
    const orgId = match?.orgId ?? repository.orgId;
    const clear = match && !others.length && id(match.id) && id(orgId);
    return clear ? { projectId: match.id, orgId } : null;
  }
  return null;
}
/** Whether anything in the project says that it runs on Vercel. */
export function isOnVercel(root) {
  const { dependencies, devDependencies } = readJson(join(root, "package.json")) ?? {};
  return (
    ["vercel.json", "vercel.ts"].some((name) => existsSync(join(root, name))) ||
    foldersFrom(root).some((folder) => existsSync(join(folder, ".vercel"))) ||
    Boolean({ ...dependencies, ...devDependencies }.vercel)
  );
}
function findTool(root, tools) {
  const own = foldersFrom(root).map((folder) => join(folder, "node_modules/.bin/vercel"));
  return own.find((path) => existsSync(path)) ?? (tools.onPath("vercel") ? "vercel" : null);
}

const targetsOf = ({ target, customEnvironmentIds }) =>
  [target ?? [], customEnvironmentIds ?? []].flat(2);
const isShared = (item) => targetsOf(item).length > 1;
/**
 * The address customers use, by the rule Vercel documents for its own
 * VERCEL_PROJECT_PRODUCTION_URL: the shortest domain of your own, or else the vercel.app one.
 */
function productionSite(domains) {
  const names = (Array.isArray(domains) ? domains : [])
    .filter(
      (domain) =>
        domain?.verified === true &&
        !domain.redirect &&
        !domain.gitBranch &&
        !domain.customEnvironmentId &&
        siteOrigin(`https://${domain.name}`),
    )
    .map(({ name }) => name)
    .sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  const name = names.find((item) => !item.endsWith(".vercel.app")) ?? names[0];
  return name ? siteOrigin(`https://${name}`) : null;
}

/** The linked project, looked at before anyone is asked anything, and how to save a key there. */
export async function openVercel(root, { tools, signal }) {
  const command = findTool(root, tools) ?? fail("vercel_missing");
  const link = vercelLink(root) ?? fail("vercel_not_linked");
  const run = async (args, input) => {
    const answer = await tools.runTool(command, args, {
      cwd: root,
      input,
      signal,
      timeout: 60_000,
      env: {
        // The folder's link decides, whatever project the shell was set to. Named here, it
        // also can't change between two calls.
        VERCEL_ORG_ID: link.orgId,
        VERCEL_PROJECT_ID: link.projectId,
        NOW_ORG_ID: undefined,
        NOW_PROJECT_ID: undefined,
        [keyName]: undefined,
        NO_COLOR: "1",
      },
    });
    if (signal.aborted) fail("interrupted");
    return answer;
  };
  const [, major, minor] = /(\d+)\.(\d+)\.\d+/.exec((await run(["--version"])).output) ?? [];
  const since = (a, b) => Number(major) > a || (Number(major) === a && Number(minor) >= b);
  if (!since(...oldest)) fail("vercel_too_old");

  const get = async (path, query = {}) => {
    const team = link.orgId.startsWith("team_") ? { teamId: link.orgId } : {};
    const search = new URLSearchParams({ ...query, ...team });
    const { code, output } = await run(["api", `${path}?${search}`, "--raw", "--non-interactive"]);
    try {
      return code === 0 ? JSON.parse(output) : null;
    } catch {
      return null;
    }
  };
  const project = await get(`/v9/projects/${link.projectId}`);
  if (project?.id !== link.projectId || (project.accountId ?? link.orgId) !== link.orgId) {
    const { code } = await run(["whoami", "--non-interactive"]);
    fail(code === 0 ? "vercel_project_missing" : "vercel_signed_out");
  }

  /** What production has under the key's name. It can hold values, so it stays in here. */
  const inProduction = async () => {
    const answer = await get(`/v10/projects/${link.projectId}/env`);
    const all = Array.isArray(answer) ? answer : answer?.envs;
    if (!Array.isArray(all)) fail("vercel_unavailable");
    return all.filter((item) => item?.key === keyName && targetsOf(item).includes("production"));
  };
  const check = async () => {
    const found = await inProduction();
    // Writing over it would put the Live key in the other environments too.
    if (found.some(isShared)) fail("vercel_key_shared");
    return found.length > 0;
  };
  const hasKey = await check();
  const query = { production: "true", redirects: "false", verified: "true", limit: "100" };
  return {
    on: "vercel",
    project: link.projectId,
    /** Whether production had a key by this name when this looked. Vercel doesn't say which. */
    hasKey,
    projectName: plain(String(project.name)).slice(0, 100),
    site: async () =>
      productionSite((await get(`/v9/projects/${link.projectId}/domains`, query))?.domains),
    /**
     * One request writes over what was there, so production is never without a key.
     * Answers whether Vercel says that it is marked sensitive.
     */
    async save(key) {
      await check();
      const where = since(64, 6) ? ["--environment", "production"] : ["production"];
      const options = ["--sensitive", "--force", "--yes", "--non-interactive"];
      const { code } = await run(["env", "add", keyName, ...where, ...options], key);
      if (code !== 0) fail("vercel_save_failed");
      const saved = await inProduction();
      if (saved.length !== 1 || isShared(saved[0])) fail("vercel_save_failed");
      return { sensitive: saved[0].type === "sensitive" };
    },
  };
}
