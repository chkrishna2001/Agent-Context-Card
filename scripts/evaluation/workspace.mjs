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
import {
  access,
  cp,
  link,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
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

// Git Bash's `/tmp` is not per process. MSYS keeps its mount table in
// shared memory keyed by the msys-2.0.dll path; the first msys process
// started in the login session resolves `/tmp` (fstab `usertemp`) from its
// own TEMP, and every later bash from the same installation reuses it,
// whatever TEMP it was started with. Every run's `/tmp` was therefore the
// user's %TEMP%, which holds all run roots: on 2026-11-30 an agent's
// `rm -rf /tmp/*` emptied it mid-campaign. A private Git copy per run gets
// its own mount table, so its `/tmp` resolves to the run's TEMP (`tmp/`).
// The copy is hard links into a user-owned base copy of Git (hard links into
// Program Files are refused), about 7,400 links and 1-2 s per run.

async function linkTree(source, destination) {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) await linkTree(from, to);
    else if (entry.isFile()) await link(from, to);
  }
}

/** Default Git for Windows install whose bash Pi would otherwise use. */
export function defaultGitInstall() {
  return path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git");
}

/** Copies `install` to `base` unless `base` already holds a Git Bash. */
export async function ensureGitBase({ base, install = defaultGitInstall() }) {
  try {
    await access(path.join(base, "bin", "bash.exe"));
  } catch {
    await cp(install, base, { recursive: true });
  }
}

/**
 * Creates `<root>/git`, a hard-linked copy of `base` (created from `install`
 * on first use), and returns its bash.exe. `base` must be on the same volume
 * as `root`.
 */
export async function createIsolatedShell({
  root,
  base,
  install = defaultGitInstall(),
}) {
  await ensureGitBase({ base, install });
  const copy = path.join(root, "git");
  await linkTree(base, copy);
  return path.join(copy, "bin", "bash.exe");
}

/** Deletes a run root created by createIsolatedWorkspace. */
export async function removeIsolatedWorkspace(root) {
  if (!path.basename(root).startsWith(WORKSPACE_ROOT_PREFIX))
    throw new Error(`Refusing to remove non-workspace directory ${root}`);
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
