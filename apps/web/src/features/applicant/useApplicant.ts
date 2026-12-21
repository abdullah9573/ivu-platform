import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import type { Application } from './contracts';

/** True when the API asks the person to register first (mock mode; see `RegistrationNeeded`). */
export const needsRegistration = (error: unknown): boolean =>
  error instanceof ApiError && error.code === 'identity.registration_required';

/** The signed-in applicant's applications. Held in the query cache only, which sign-out clears. */
export const useMyApplications = () =>
  useQuery({
    queryKey: ['applicant', 'applications'],
    queryFn: () => api.myApplications(),
    retry: false,
  });

/**
 * One application. While a document is still in its virus check, it asks again every second, so
 * the status changes on screen without a reload.
 */
export const useMyApplication = (id: string) =>
  useQuery({
    queryKey: ['applicant', 'application', id],
    queryFn: () => api.myApplication(id),
    enabled: Boolean(id),
    retry: false,
  });

/**
 * True while a sent document waits for its virus check. A document whose bytes never arrived
 * (`awaiting_upload`) is not waiting for anything, so it never keeps a poll alive.
 */
export const scanRunning = (app: Application | undefined): boolean =>
  Boolean(app?.documents.some((d) => d.status === 'uploaded' && d.scanStatus === 'pending'));

/** How the scan poll backs off: 1 s, 2 s, 4 s, then every 15 s, for at most two minutes. */
export const POLL = { firstMs: 1000, maxMs: 15_000, limitMs: 120_000 };

/** The wait before the next poll after `ms`, doubling up to the maximum. */
export const nextPollDelay = (ms: number): number => Math.min(ms * 2, POLL.maxMs);

/** The offer on one application. */
export const useMyOffer = (applicationId: string) =>
  useQuery({
    queryKey: ['applicant', 'offer', applicationId],
    queryFn: () => api.offer(applicationId),
    enabled: Boolean(applicationId),
    retry: false,
  });

/** The privacy notice an application asks consent to. */
export const useConsentNotice = (applicationId: string | undefined) =>
  useQuery({
    queryKey: ['applicant', 'notice', applicationId],
    queryFn: () => api.consentNotice(applicationId ?? ''),
    enabled: Boolean(applicationId),
    retry: false,
  });
