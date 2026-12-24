import { HttpException, HttpStatus, NotFoundException } from '@nestjs/common';

// The core side of a report export (Milestone 1 task 66; TEN-05, task 57):
// the purpose the second approver sees, the link window and core's fixed
// refusals. The export steps are described in report-exports.ts.

/**
 * How the export's purpose is named in core.data_exports: the report and
 * its period, so the second approver sees exactly what is exported (task
 * 66 commit review), for example `pilot_report_trial_balance_20990101_20991231`.
 */
export function purposeCode(reportCode: string, from: string, to: string): string {
  return `pilot_report_${reportCode}_${from.replaceAll('-', '')}_${to.replaceAll('-', '')}`;
}

/** How long after the release links may be made (the guard holds the same rule). */
export const REPORT_LINK_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Core refusals of an export request or release, with their status (fixed codes). */
const CORE_REFUSALS: Readonly<Record<string, number>> = {
  'core.permission_denied': HttpStatus.FORBIDDEN,
  'core.export_not_found': HttpStatus.NOT_FOUND,
  'core.export_not_approved': HttpStatus.CONFLICT,
  'core.export_expired': HttpStatus.CONFLICT,
  'core.export_larger_than_approved': HttpStatus.CONFLICT,
  'core.export_too_large': HttpStatus.UNPROCESSABLE_ENTITY,
  'core.export_size_invalid': HttpStatus.UNPROCESSABLE_ENTITY,
  'core.export_rate_limited': HttpStatus.CONFLICT,
  'core.export_bulk_open': HttpStatus.CONFLICT,
  'core.export_no_auditor': HttpStatus.CONFLICT,
};

/** A core export refusal as a fixed problem; anything else unchanged. */
function coreProblem(error: unknown): unknown {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = /^(core\.[a-z_]+):/.exec(current.message)?.[1];
    const status = code === undefined ? undefined : CORE_REFUSALS[code];
    if (code !== undefined && status !== undefined) {
      if (status === HttpStatus.NOT_FOUND) return new NotFoundException();
      return new HttpException({ code }, status);
    }
    current = current.cause;
  }
  return error;
}

/** Runs `work` and turns a core export refusal into its fixed problem. */
export async function coreMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw coreProblem(error);
  }
}
