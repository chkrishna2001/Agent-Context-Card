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
