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
