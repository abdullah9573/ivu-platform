import {
  ConflictException,
  Logger,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { EnrollmentRefusedError } from '../../../compliance/index.js';
import { structureProblem } from '../../academic-structure/application/structure-access.js';
import { COURSE_ERROR_STATUS, courseErrorOf, duplicateCodeOf } from '../domain/course-rules.js';

/** The sis log channel. */
export const logger = new Logger('Sis');

// The fixed refusals of course registration (Milestone 1 task 29; PG-8),
// split from course-registration.ts (size rule SIZE-1): a refusal is a
// fixed code, never a database message.

/** The SQLSTATE and constraint of a database error, if any. */
export function sqlStateOf(error: unknown): { state?: string; constraint?: string } {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      const constraint = (current as { constraint?: unknown }).constraint;
      return { state: code, ...(typeof constraint === 'string' ? { constraint } : {}) };
    }
    current = current.cause;
  }
  return {};
}

/** Turns a course registration refusal into a fixed problem; others pass on. */
export function courseProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof EnrollmentRefusedError) return new ConflictException({ code: error.code });
  const code = courseErrorOf(error);
  if (code !== undefined) {
    const status = COURSE_ERROR_STATUS[code];
    if (status === 403) return new ForbiddenException({ code });
    if (status === 404) return new NotFoundException();
    if (status === 409) return new ConflictException({ code });
    if (status === 429) return new HttpException({ code }, 429);
    return new UnprocessableEntityException({ code });
  }
  const { state, constraint } = sqlStateOf(error);
  // A concurrent duplicate reaches the unique index the definer's check
  // guards (no second active enrollment, one live waitlist place).
  if (state === '23505') return new ConflictException({ code: duplicateCodeOf(constraint) });
  return structureProblem(error);
}

/** Runs `work`, turning a course refusal into its fixed problem. */
export async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw courseProblem(error);
  }
}
