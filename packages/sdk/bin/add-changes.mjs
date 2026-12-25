import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CliError, fail } from "./cli-http.mjs";
import { changedLines } from "./referrals-edits.mjs";
import { readSetupFile, replaceSetupFile, writeSetupFile } from "./setup-files.mjs";

// How “commish add” changes a project: one package, new files, and lines in files that
// exist, each of them shown.

/** Whether the project already has a copy of the SDK with this part of it. */
export function hasSdk(root, part) {
  try {
    const own = JSON.parse(readSetupFile(root, "package.json", { profile: "configuration" }));
    if (!own.dependencies?.["@commish/sdk"]) return false;
  } catch {
    return false;
  }
  for (let folder = realpathSync(root); ; folder = dirname(folder)) {
    const path = "node_modules/@commish/sdk";
    if (existsSync(join(folder, path))) return existsSync(join(folder, path, `dist/${part}.js`));
    if (dirname(folder) === folder) return false;
  }
}
const adders = {
  pnpm: ["add", "--save-exact"],
  npm: ["install", "--save-exact"],
  yarn: ["add", "--exact"],
  bun: ["add", "--exact"],
};
export async function install(
  root,
  manager,
  { spec, named, part },
  { notify, signal, launch = spawn },
) {
  // One that was named can hold something else than the one that is there.
  if (hasSdk(root, part) && !named) return;
  const here = manager === "pnpm" && existsSync(join(root, "pnpm-workspace.yaml"));
  const args = [...adders[manager], ...(here ? ["--workspace-root"] : []), spec];
  const run = [manager, ...args].join(" ");
  notify({ status: "installing", run });
  const code = await new Promise((settle) => {
    const child = launch(manager, args, { cwd: root, stdio: "ignore", shell: false, signal });
    child.once("error", () => settle(1));
    child.once("exit", settle);
  });
  if (signal.aborted) fail("interrupted");
  if (code !== 0 || !hasSdk(root, part)) throw new CliError("install_failed", { run });
}

export const plainChange = ({ path, before, after }) => ({
  status: "change",
  path,
  lines: changedLines(before, after).map(([sign, number, text]) => `${sign}${number} ${text}`),
});
/** Writes what is missing, one whole file at a time, so a stopped run can go on. */
export function writeChanges(root, readPlan, notify) {
  let plan = readPlan();
  for (const { path, body } of plan.files.filter((file) => !file.exists))
    writeSetupFile(root, path, body, { directoryMode: 0o755 });
  for (let round = 0; round < 50; round += 1) {
    // Read again after each change, because two of them can be in one file.
    plan = readPlan();
    const [edit] = plan.steps.flatMap((step) => step.edits);
    if (!edit) return plan;
    notify({ ...plainChange(edit), edit });
    replaceSetupFile(root, edit.path, edit.before, edit.after);
  }
  return fail("setup_file_conflict");
}
/** The package to install: the same version as this command, or a copy that was named. */
export function packageFrom(value, version) {
  if (value === undefined) return { spec: `@commish/sdk@${version}`, named: false };
  const spec = resolve(value);
  if (!spec.endsWith(".tgz") || !existsSync(spec)) fail("invalid_package");
  return { spec, named: true };
}
