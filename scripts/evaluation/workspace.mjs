// Isolated per-run workspaces for the A/B harness.
//
// Every run gets a fresh private root `<os temp>/acc-w-XXXXXX/` holding only
// `repo/` (the agent's cwd) and `tmp/` (its TEMP/TMP/TMPDIR scratch). Until
// 2026-11-29 workspaces lived at `<output>/<instance>/<model>/<arm>/r<k>/w`
// inside this repository: agents `cd`'d upward and found sibling arms' live
// workspaces, old campaigns, reports naming the arm, and this repo itself
// (whose AGENTS.md Pi would also load as a context file). The temp root's
// ancestors contain no runs, reports or arm/instance/campaign names; other
// runs' roots are siblings only under the OS temp dir, and the escape audit
// (metrics.mjs auditWorkspaceEscapes) flags any access to them.
//
// Workspaces are kept after the run by default so a run can be inspected or
// re-graded from its files; run.mjs's `--remove-workspace` (or config
// `removeWorkspace: true`) deletes the root once the patch, validation and
// snapshots have been captured. The report records the path either way.
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WORKSPACE_ROOT_PREFIX } from "./metrics.mjs";

function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

/**
 * Creates a fresh run root under `tmpRoot` (default os.tmpdir()). Throws if
 * the root would overlap any `forbidden` directory (the repository, the
 * campaign output tree). The `workspace` directory itself is not created:
 * workspace preparation copies or clones into it.
 */
export async function createIsolatedWorkspace({
  tmpRoot = os.tmpdir(),
  forbidden = [],
} = {}) {
  const base = await realpath(tmpRoot);
  const root = await realpath(
    await mkdtemp(path.join(base, WORKSPACE_ROOT_PREFIX)),
  );
  for (const directory of forbidden) {
    const resolved = path.resolve(directory);
    if (isInside(root, resolved) || isInside(resolved, root)) {
      await rm(root, { recursive: true, force: true });
      throw new Error(
        `Isolated workspace root ${root} overlaps ${resolved}; point TMP/TEMP outside the repository and output tree`,
      );
    }
  }
  const scratch = path.join(root, "tmp");
  await mkdir(scratch);
  return { root, workspace: path.join(root, "repo"), scratch, tmpRoot: base };
}

/** Deletes a run root created by createIsolatedWorkspace. */
export async function removeIsolatedWorkspace(root) {
  if (!path.basename(root).startsWith(WORKSPACE_ROOT_PREFIX))
    throw new Error(`Refusing to remove non-workspace directory ${root}`);
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
