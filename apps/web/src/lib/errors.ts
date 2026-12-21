/** One refused field of a request, from an RFC 9457 problem: where it is and why, never its value. */
export interface ProblemField {
  /** Dotted path of the field, for example `formAnswers.birthDate`. */
  path: string;
  /** A fixed issue code such as `required` or `too_big`. */
  code: string;
}

/**
 * An error answer from the API, with a message that is safe to show. `code` and `fields` come from
 * the problem body (`packages/contracts/src/common/problem.ts`) when the API sent one, so a screen
 * can say which field to fix or why the server refused, without ever showing raw server text.
 */
export class ApiError extends Error {
  status: number;
  /** The problem's fixed machine code, for example `admissions.application_incomplete`. */
  code?: string;
  /** The refused fields of the request body. */
  fields: ProblemField[];
  constructor(status: number, message: string, code?: string, fields: ProblemField[] = []) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

/** Errors say what to do, never blame the user. */
export const FRIENDLY: Record<number, string> = {
  401: 'Your session ended. Sign in again to continue.',
  403: 'You do not have access to this page. Ask support if you think this is wrong.',
  409: 'This changed while you were working. Refresh the page and try again.',
  400: 'Some answers need a change. Check them and try again.',
  413: 'This file is too large. Choose a smaller file and try again.',
  415: 'This type of file is not accepted. Upload a PDF, PNG or JPEG file.',
  422: 'Some answers need a change. Check them and try again.',
  429: 'Too many requests. Wait a minute and try again.',
};

const CODE = /^[a-z][a-z0-9_.]{0,99}$/;
const PATH = /^[A-Za-z0-9_.]{0,200}$/;
const FIELD_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Reads the code and refused fields of an RFC 9457 problem body. Anything that is not the
 * contract's shape is dropped, so a strange answer can never put its text on the screen.
 */
export function readProblem(body: unknown): { code?: string; fields: ProblemField[] } {
  if (typeof body !== 'object' || body === null) return { fields: [] };
  const { code, errors } = body as { code?: unknown; errors?: unknown };
  const fields = Array.isArray(errors)
    ? errors
        .slice(0, 50)
        .filter(
          (e): e is ProblemField =>
            typeof e === 'object' &&
            e !== null &&
            typeof (e as ProblemField).path === 'string' &&
            typeof (e as ProblemField).code === 'string' &&
            PATH.test((e as ProblemField).path) &&
            FIELD_CODE.test((e as ProblemField).code),
        )
        .map((e) => ({ path: e.path, code: e.code }))
    : [];
  return { code: typeof code === 'string' && CODE.test(code) ? code : undefined, fields };
}
