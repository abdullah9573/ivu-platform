'use client';

import { useCallback, useState, type ReactNode } from 'react';
import { Banner, Button, Skeleton, StatusChip } from '@/design-system';
import { SAMPLE_DATA_TITLE } from '@/features/later-phase/laterPhase';
import { ApiError } from '@/lib/api';
import { TONE } from './model';

/** A status word with its colour (Design principle 5). */
export function Status({ children }: { children: string }) {
  return <StatusChip tone={TONE[children] ?? 'neutral'}>{children}</StatusChip>;
}

/**
 * A plain "not found" page. The API answers 404 both for a record that does not exist and for one
 * outside the caller's tenant, so the two read the same and a stranger learns nothing (TEN-01).
 */
export function NotFound({ back, backLabel }: { back: string; backLabel: string }) {
  return (
    <>
      <h1>Not found</h1>
      <p>We could not find this. Check the address, or go back and choose it from the list.</p>
      <div>
        <Button href={back}>{backLabel}</Button>
      </div>
    </>
  );
}

/** True when an error is the API's 404. */
export const isNotFound = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 404;

/**
 * Loading, not found and error states of a franchise screen. A 404 shows "not found", never the
 * screen, so nothing about another tenant's record is shown.
 */
export function Loaded<T>({
  q,
  back,
  backLabel,
  children,
}: {
  q: { data?: T; isLoading: boolean; error: unknown };
  back: string;
  backLabel: string;
  children: (data: T) => ReactNode;
}) {
  if (q.isLoading) return <Skeleton />;
  if (isNotFound(q.error)) return <NotFound back={back} backLabel={backLabel} />;
  if (q.error || q.data === undefined)
    return (
      <Banner tone="danger" title="We could not load this page.">
        Refresh the page. If it keeps happening, contact support.
      </Banner>
    );
  return <>{children(q.data)}</>;
}

/** The message of a failed command, safe to show. */
export const errorText = (e: unknown): string =>
  e instanceof ApiError ? e.message : 'We could not save this. Try again in a moment.';

/** A saved change, announced to screen readers. */
export function Saved({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div role="status">
      <Banner tone="success" title={title}>
        {children ?? 'The change is saved and recorded.'}
      </Banner>
    </div>
  );
}

/** A failed change inside a dialog, announced at once. */
export function Failed({ message }: { message: string }) {
  return (
    <div role="alert">
      <Banner tone="danger" title="This was not saved.">
        {message}
      </Banner>
    </div>
  );
}

/**
 * Answers that mean the request was refused and nothing was done: only then may the next attempt
 * use a new key. A 409 may mean the first request is still running (`idempotency.in_progress`)
 * and a 429 asks to wait, so both keep the key, as do network failures and server errors.
 */
const REFUSED = new Set([400, 403, 404, 422]);

/** True when an error means nothing was done, so a new idempotency key is safe. */
export const refusedOutright = (error: unknown): boolean =>
  error instanceof ApiError && REFUSED.has(error.status);

/**
 * The idempotency key of one form (CMS-FIN-02, "Retries are safe"). A retry reuses it, so nothing
 * is done twice. After an outright refusal (400, 403, 404 or 422) the next attempt, usually with
 * corrected input, gets a new key: the API refuses a known key with a different body.
 */
export function useWriteKey(): [string, (error: unknown) => void] {
  const [key, setKey] = useState(() => crypto.randomUUID());
  const afterError = useCallback((error: unknown) => {
    if (refusedOutright(error)) setKey(crypto.randomUUID());
  }, []);
  return [key, afterError];
}

/** The title row of a centre portal screen: title and summary, then the actions on the right. */
export function PageHead({
  title,
  sub,
  side,
}: {
  title: string;
  sub?: ReactNode;
  side?: ReactNode;
}) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {sub ? <p className="page-sub">{sub}</p> : null}
      </div>
      {side ? <div className="page-head-side">{side}</div> : null}
    </div>
  );
}

/**
 * The marker over invented content of a later-phase part (Decisions 23), word for word. Outside
 * mock mode the part shows `ComingLater` instead and loads nothing.
 */
export function SampleNote() {
  return (
    <Banner tone="info" title={SAMPLE_DATA_TITLE}>
      These records are invented to show how this part will work.
    </Banner>
  );
}

/** A later-phase part outside mock mode: it says so and offers nothing. */
export function ComingLater({ what }: { what: string }) {
  return <p className="muted">{what} come later. There is nothing to show here yet.</p>;
}

/**
 * An action of a later-phase feature: shown where the design puts it, but locked until the
 * feature is built (Decisions 22). It never calls the API.
 */
export function LockedButton({
  children,
  variant = 'secondary',
}: {
  children: string;
  variant?: 'primary' | 'secondary';
}) {
  return (
    <Button variant={variant} disabled title="Locked until this feature is built">
      {children}
    </Button>
  );
}
