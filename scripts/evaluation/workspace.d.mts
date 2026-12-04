export interface IsolatedWorkspace {
  root: string;
  workspace: string;
  scratch: string;
  tmpRoot: string;
}

export function createIsolatedWorkspace(options?: {
  tmpRoot?: string;
  forbidden?: string[];
}): Promise<IsolatedWorkspace>;
export function removeIsolatedWorkspace(root: string): Promise<void>;
export function defaultGitInstall(): string;
export function ensureGitBase(options: {
  base: string;
  install?: string;
}): Promise<void>;
export function createIsolatedShell(options: {
  root: string;
  base: string;
  install?: string;
}): Promise<string>;
