/** An error answer from the API, with a message that is safe to show. */
export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Errors say what to do, never blame the user. */
export const FRIENDLY: Record<number, string> = {
  401: 'Your session ended. Sign in again to continue.',
  403: 'You do not have access to this page. Ask support if you think this is wrong.',
  409: 'This changed while you were working. Refresh the page and try again.',
  429: 'Too many requests. Wait a minute and try again.',
};
