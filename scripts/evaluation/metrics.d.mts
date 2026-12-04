/* eslint-disable @typescript-eslint/no-explicit-any -- Declaration shim for dependency-free JavaScript metrics. */

export interface JsonLinesResult {
  records: any[];
  errors: Array<{ line: number; detail: string; text: string }>;
}

export function parseJsonLines(text: string): JsonLinesResult;
export function zeroHotEvidenceAssertion(
  hotEvidence: unknown,
  previousMutations?: number,
): { name: string; pass: boolean; detail: string };
export const NEAR_WINDOW_SHARE: number;
export function analyzeTrace(
  text: string,
  durationMs?: number,
  options?: { contextWindow?: number },
): any;
export function analyzeSession(text: string): any;
export function analyzeSessionFiles(paths: string[]): Promise<any[]>;
export function aggregateTurns(turns: any[]): any;
export function summarizeAudits(sessions: any[]): any;
export function distribution(values: number[]): any;
export function summarizeRepeatedRuns(
  runs: any[],
  comparison?: { baseline: string; candidate: string },
): any;
export function percentChange(
  baseline: number,
  candidate: number,
): number | undefined;
export function checkContextWindowConfig(
  config: any,
  model: string,
): number | undefined;
export function serverContextSize(props: unknown): number | undefined;

export const WORKSPACE_ROOT_PREFIX: string;
export const ESCAPE_ALLOWLIST: Array<{
  name: string;
  read: boolean;
  write: boolean;
}>;
export function canonicalPath(value: string): string | undefined;
export interface SessionToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}
export function sessionToolCalls(text: string): SessionToolCall[];
export interface WorkspaceEscape {
  tool: string;
  toolCallId?: string;
  argument: string;
  resolvedPath: string;
  write: boolean;
}
export interface WorkspaceEscapeAudit {
  toolCallsAudited: number;
  escapes: WorkspaceEscape[];
  writeEscapes: number;
  valid: boolean;
}
export interface WorkspaceEscapeOptions {
  workspace: string;
  runRoot?: string;
  tempDirs?: string[];
  posixTmp?: string;
  home?: string;
  allow?: string[];
}
export function auditWorkspaceEscapes(
  toolCalls: SessionToolCall[],
  options: WorkspaceEscapeOptions,
): WorkspaceEscapeAudit;
export function createLiveEscapeMonitor(options: WorkspaceEscapeOptions): {
  observe(line: string): WorkspaceEscape | undefined;
};
