import type { ToolExecutionResult } from './tool-provider.js';

export const TOOL_RESULT_STATUSES = Object.freeze([
  'ok',
  'empty',
  'truncated',
  'partial',
  'needs_confirmation',
  'unavailable',
  'blocked',
  'secret_withheld',
] as const);

export type ToolResultStatus = typeof TOOL_RESULT_STATUSES[number];

const STATUS_SET: ReadonlySet<string> = new Set(TOOL_RESULT_STATUSES);

export function toolResultStatus(result: ToolExecutionResult): ToolResultStatus | undefined {
  const status = result.evidence?.facts.status;
  return typeof status === 'string' && STATUS_SET.has(status)
    ? status as ToolResultStatus
    : undefined;
}

export function withToolStatus(
  result: ToolExecutionResult,
  status: ToolResultStatus,
  facts: Readonly<Record<string, string | number | boolean>> = {},
): ToolExecutionResult {
  return Object.freeze({
    ...result,
    evidence: {
      facts: Object.freeze({
        ...(result.evidence?.facts ?? {}),
        status,
        ...facts,
      }),
    },
  });
}
