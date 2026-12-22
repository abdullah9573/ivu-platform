import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
  BadRequestException,
} from '@nestjs/common';
import { financeProblem } from '../../shared/application/finance-access.js';
import { PAYMENT_ERROR_STATUS, paymentErrorOf } from '../domain/payment-error.js';

// Shared pieces of the payment routes (Milestone 1 task 31; threat model
// API-5, PG-8): a payment refusal becomes a fixed code; anything else goes
// through the finance mapping, which never echoes a database message.

/**
 * The service principal of verified payment webhooks (migration
 * 20261222190100): the actor of every write a webhook makes. Never a
 * person, never an AI agent (AGENTS.md section 4).
 */
export const PAYMENT_WEBHOOK_SERVICE_PRINCIPAL_ID = '019b2a00-0000-7000-8000-0000000000a2';

/** Turns a payment or finance refusal into a fixed problem. */
export function paymentProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const payment = paymentErrorOf(error);
  if (payment === undefined) return financeProblem(error);
  const body = { code: payment.code };
  switch (PAYMENT_ERROR_STATUS[payment.code]) {
    case 400:
      return new BadRequestException(body);
    case 403:
      return new ForbiddenException(body);
    case 404:
      // Never says whether someone else's invoice or session exists (TEN-01).
      return new NotFoundException();
    case 409:
      return new ConflictException(body);
    case 422:
      return new UnprocessableEntityException(body);
    case 429:
      return new HttpException(body, HttpStatus.TOO_MANY_REQUESTS);
    case 503:
      return new ServiceUnavailableException(body);
    default:
      return new InternalServerErrorException(body);
  }
}

/** Runs `work` and maps its refusals (paymentProblem). */
export async function paymentRefusalsMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw paymentProblem(error);
  }
}
