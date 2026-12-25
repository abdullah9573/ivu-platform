import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { STATUS_CODES } from 'node:http';
import { ModelCallError } from '../model-calls/domain/model-call-error.js';

// RFC 9457 problem details, the API's error shape (@ivu/contracts
// ProblemSchema): a fixed code and the request's correlation ID, never a
// provider message, a SQL error, the failing value or personal data.

/** A refused request with a fixed code (and refused fields, path and code only). */
export class ProblemException extends HttpException {
  constructor(
    status: number,
    readonly code: string,
    readonly fields?: readonly { path: string; code: string }[],
  ) {
    super(code, status);
  }
}

interface Reply {
  status(code: number): Reply;
  header(name: string, value: string): Reply;
  send(body: unknown): void;
}

/** The correlation ID the request carries (set by main.ts / the controller). */
interface RequestWithCorrelation {
  correlationId?: string;
}

/** The one exception filter: everything leaves as a problem body. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('Problem');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const reply = http.getResponse<Reply>();
    const correlationId = http.getRequest<RequestWithCorrelation>().correlationId ?? '';
    const { status, code, errors } = this.describe(exception);
    reply
      .status(status)
      .header('content-type', 'application/problem+json')
      .send({
        type: 'about:blank',
        title: STATUS_CODES[status] ?? 'Error',
        status,
        code,
        correlationId,
        ...(errors === undefined ? {} : { errors }),
      });
  }

  private describe(exception: unknown): {
    status: number;
    code: string;
    errors?: readonly { path: string; code: string }[];
  } {
    if (exception instanceof ModelCallError)
      return { status: exception.status, code: exception.code };
    if (exception instanceof ProblemException) {
      return { status: exception.getStatus(), code: exception.code, errors: exception.fields };
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      return { status, code: status === 404 ? 'not_found' : 'request_refused' };
    }
    // Logged by class name only: the message may quote a query or a payload.
    this.logger.error(`unexpected error: ${(exception as Error)?.name ?? 'unknown'}`);
    return { status: 500, code: 'internal_error' };
  }
}
