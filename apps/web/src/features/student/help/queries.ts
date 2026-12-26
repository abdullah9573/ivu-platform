'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { OWN_KEY } from '@/lib/useApi';

// Reads of the person's own requests. Each key holds the person, so another person's cached
// answers are never shown (the cache is also cleared on sign-out).

/** The cache key of one kind of own request. */
export const ownKey = (personId: string, ...rest: string[]) => [OWN_KEY, personId, ...rest];

/** The person's own tickets. */
export function useMyTickets() {
  const viewer = useViewer();
  return useQuery({
    queryKey: ownKey(viewer.personId, 'tickets'),
    queryFn: () => api.myTickets(viewer),
    retry: false,
  });
}

/** One own ticket with its messages. */
export function useMyTicket(id: string) {
  const viewer = useViewer();
  return useQuery({
    queryKey: ownKey(viewer.personId, 'tickets', id),
    queryFn: () => api.myTicket(viewer, id),
    enabled: Boolean(id),
    retry: false,
  });
}

/** The student's own enrolment letters. */
export function useMyLetters() {
  const { personId } = useViewer();
  return useQuery({
    queryKey: ownKey(personId, 'letters'),
    queryFn: () => api.ownEnrolmentLetters(),
    retry: false,
  });
}

/** The student's own registration (courses, waitlist places, holds). */
export function useMyRegistration() {
  const viewer = useViewer();
  return useQuery({
    queryKey: ownKey(viewer.personId, 'registration-courses'),
    queryFn: () => api.myRegistration(viewer),
    retry: false,
  });
}

/** Reads one kind of own request again after a change. */
export function useRefresh() {
  const client = useQueryClient();
  const { personId } = useViewer();
  return (...rest: string[]) => client.invalidateQueries({ queryKey: ownKey(personId, ...rest) });
}
