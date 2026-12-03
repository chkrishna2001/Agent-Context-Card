export interface ExpectedFile {
  file: string;
  sha256: string;
}
export interface TreeReference {
  expected: Map<string, ExpectedFile>;
  listed: Set<string>;
}
export interface IntegrityMismatch {
  file: string;
  reason: "missing" | "hash" | "added" | "removed";
  expected?: string;
  actual?: string;
}
export interface TreeCheck {
  root: string;
  checked: number;
  hashed: number;
  mismatches: IntegrityMismatch[];
}
export interface IntegrityResult {
  ok: boolean;
  trees: Array<{
    root: string;
    checked: number;
    hashed: number;
    mismatches: number;
  }>;
  mismatches: IntegrityMismatch[];
  durationMs: number;
}

export function recordHash(file: string): Promise<string>;
export function parseRecord(
  text: string,
): Array<{ path: string; sha256?: string }>;
export function sitePackagesReference(
  directory: string,
): Promise<TreeReference>;
export function checkTree(options: {
  root: string;
  expected: Map<string, ExpectedFile>;
  listed: Set<string>;
  cacheFile?: string;
}): Promise<TreeCheck>;
export function pythonSitePackages(python?: string): string[];
export function gitBaseReference(options: {
  base: string;
  install: string;
  manifestFile: string;
}): Promise<TreeReference>;
export function createIntegrityGate(options: {
  sitePackages?: string[];
  gitBase?: string;
  gitInstall?: string;
  cacheDir: string;
}): { check(): Promise<IntegrityResult> };
