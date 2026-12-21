'use client';

import { DataTable, StatusChip, type DataTableColumn } from '@/design-system';
import { QueryState } from '@/lib/QueryState';
import { useFranchiseLaterPhase } from '@/lib/useApi';
import type { FranchiseSampleData } from './model';
import { LockedButton, PageHead } from './ui';

type Room = FranchiseSampleData['centre']['rooms'][number];
type Booking = FranchiseSampleData['centre']['bookings'][number];

const roomColumns: DataTableColumn<Room & Record<string, unknown>>[] = [
  { key: 'room', label: 'Room', render: (r) => <strong>{r.room}</strong> },
  { key: 'seats', label: 'Seats' },
  { key: 'equipment', label: 'Equipment' },
  { key: 'access', label: 'Access' },
  { key: 'today', label: 'Today', render: (r) => <StatusChip tone={r.tone}>{r.today}</StatusChip> },
];

const bookingColumns: DataTableColumn<Booking & Record<string, unknown>>[] = [
  { key: 'time', label: 'Time', render: (b) => <strong>{b.time}</strong> },
  { key: 'who', label: 'Who' },
  { key: 'room', label: 'Room' },
  { key: 'purpose', label: 'For' },
];

/**
 * Centre and rooms (SRS OPS-04), laid out as screen design 07 page 10: rooms, today's bookings and
 * opening hours. The feature is later-phase (Phase 4): the page renders only in mock mode under
 * the sample-data banner of LaterPhaseGate, and adding rooms and bookings is locked (Decisions
 * 22, 23).
 */
export function CentrePage() {
  const q = useFranchiseLaterPhase(true);
  return (
    <QueryState q={q}>
      {({ centre: c }) => (
        <>
          <PageHead
            title="Centre and rooms"
            sub={c.summary}
            side={
              <>
                <LockedButton>Add a room</LockedButton>
                <LockedButton>New booking</LockedButton>
              </>
            }
          />
          <DataTable columns={roomColumns} rows={c.rooms.map((r) => ({ ...r }))} caption="Rooms" />
          <div className="split">
            <section className="app-group">
              <h2>Bookings today</h2>
              <DataTable
                columns={bookingColumns}
                rows={c.bookings.map((b) => ({ ...b }))}
                caption="Bookings today"
              />
            </section>
            <aside className="split-aside">
              <section className="app-group">
                <h2>Opening hours</h2>
                {c.hours.map((h) => (
                  <div key={h.title}>
                    <h3>{h.title}</h3>
                    <p className="muted">{h.text}</p>
                  </div>
                ))}
              </section>
              <div className="side-note">
                <p>A booking over a room&apos;s capacity is refused automatically.</p>
              </div>
            </aside>
          </div>
          <nav aria-label="Related pages" className="row related-links">
            <a href="/franchise/centres/brand-assets">Brand assets</a>
          </nav>
        </>
      )}
    </QueryState>
  );
}
