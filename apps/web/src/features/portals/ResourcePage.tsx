'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  Banner,
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Pagination,
  SegmentedControl,
  Select,
  TextArea,
  TextField,
  StatTile,
  StatusChip,
  type DataTableColumn,
} from '@/design-system';
import type { Permission } from '@/features/auth/permissions';
import { api, ApiError } from '@/lib/api';
import { formatDateTime, formatMinor, formatPercentBp } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useOptions, useRows } from '@/lib/useApi';
import type { ListRow } from '@/mocks/portal-data';
import { useViewer } from '@/features/auth/useViewer';
import { LockedAction, useLaterPhaseMode } from '@/features/later-phase/LaterPhaseMode';

const PAGE_SIZE = 10;

type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/** How one column of a list screen is shown. */
export interface ColumnSpec {
  key: string;
  label: string;
  kind?: 'text' | 'status' | 'date' | 'money' | 'percent';
  /** Turns the cell into a link. `{id}` is replaced by the row id. */
  href?: string;
  /** For money columns: the field that holds the currency code. */
  currencyKey?: string;
  align?: 'left' | 'right';
}

/** How one server command is offered. Whether it is offered is the server's decision. */
export interface ActionSpec {
  /** The command's name in the API path, matched against the row's allowed actions. */
  id: string;
  /** The button: a verb and what it acts on ("Approve refund"), as the Design voice rules ask. */
  label: string;
  /** The success message once the server has done it ("Refund approved."). */
  done: string;
  /** Asks for a written explanation, sent with the command. */
  note?: string;
  title: string;
  text: string;
  primary?: boolean;
}

/** One number above a list, computed from its rows. */
export interface StatSpec {
  label: string;
  value: (rows: ListRow[]) => string;
  note?: (rows: ListRow[]) => string;
  trend?: 'good' | 'warn' | 'bad';
}

/** One field of a list screen's create form. */
export interface FieldSpec {
  key: string;
  label: string;
  type: 'text' | 'email' | 'area' | 'select';
  options?: string[];
  /** The API path that lists the choices. */
  optionsFrom?: string;
}

/** A short form that adds one row. */
export interface CreateSpec {
  needs: Permission;
  button: string;
  title: string;
  submit: string;
  fields: FieldSpec[];
}

/** Everything that defines one list screen. */
export interface ResourceSpec {
  create?: CreateSpec;
  /** Related pages, shown above the table. */
  links?: { label: string; href: string }[];
  resource: string;
  title: string;
  intro: string;
  columns: ColumnSpec[];
  stats?: StatSpec[];
  /** Filter by the values of the status field. */
  filterField?: string;
  emptyTitle: string;
  emptyText: string;
  actions?: ActionSpec[];
  /** Shown above the table when it explains a rule, such as who may approve. */
  rule?: string;
}

const TONES: Record<string, Tone> = {
  New: 'info',
  Open: 'info',
  Enrolled: 'success',
  Full: 'neutral',
  'In review': 'info',
  Contacted: 'info',
  Applied: 'success',
  Invited: 'info',
  Preparing: 'info',
  'Waiting for approval': 'warning',
  'Waiting for headquarters': 'info',
  'Waiting for receiving centre': 'warning',
  'Ready for decision': 'warning',
  'Waiting for student': 'warning',
  'Waiting for you': 'warning',
  'Inspection due': 'warning',
  'Renewal due': 'warning',
  'Academic notice': 'warning',
  'Under legal review': 'warning',
  'Due diligence': 'neutral',
  Overdue: 'danger',
  Revoked: 'danger',
  Rejected: 'danger',
  Active: 'success',
  Approved: 'success',
  Paid: 'success',
  Decided: 'success',
  Resolved: 'success',
  'Fix sent': 'info',
  Closed: 'neutral',
  Ready: 'success',
  'Good standing': 'success',
};

function cell(spec: ColumnSpec, row: ListRow): ReactNode {
  const v = row[spec.key];
  if (v === undefined || v === null || v === '') return '—';
  if (spec.href)
    return <a href={spec.href.replace('{id}', encodeURIComponent(row.id))}>{String(v)}</a>;
  if (spec.kind === 'status')
    return <StatusChip tone={TONES[String(v)] ?? 'neutral'}>{String(v)}</StatusChip>;
  if (spec.kind === 'date') return formatDateTime(String(v));
  if (spec.kind === 'money')
    return formatMinor(String(v), String(row[spec.currencyKey ?? 'currency'] ?? ''));
  if (spec.kind === 'percent') return formatPercentBp(Number(v));
  return String(v);
}

/** A select whose choices may come from the API. */
function ChoiceField({
  field,
  value,
  onChange,
}: {
  field: FieldSpec;
  value: string;
  onChange: (value: string) => void;
}) {
  const loaded = useOptions(field.optionsFrom);
  const choices = field.options ?? loaded.data ?? [];
  const first = choices[0];
  useEffect(() => {
    if (!value && first) onChange(first);
  }, [value, first, onChange]);
  return (
    <Select
      label={field.label}
      value={value}
      onChange={onChange}
      options={choices.map((o) => ({ value: o, label: o }))}
    />
  );
}

function CreateDialog({
  spec,
  resource,
  onClose,
  onDone,
}: {
  spec: CreateSpec;
  resource: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [key] = useState(() => crypto.randomUUID());

  const viewer = useViewer();
  const set = useCallback(
    (name: string, value: string) => setValues((v) => ({ ...v, [name]: value })),
    [],
  );
  const value = (f: FieldSpec) => values[f.key] ?? '';

  const send = async () => {
    const found: Record<string, string> = {};
    for (const f of spec.fields) {
      const v = value(f).trim();
      if (!v) found[f.key] = `Enter the ${f.label.toLowerCase()}.`;
      else if (f.type === 'email' && !/^\S+@\S+\.\S+$/.test(v))
        found[f.key] = 'Enter an email address, like name@example.com.';
    }
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setFailed(false);
    try {
      await api.create(
        resource,
        Object.fromEntries(spec.fields.map((f) => [f.key, value(f).trim()])),
        viewer,
        key,
      );
      onDone();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open title={spec.title} onClose={onClose}>
      {spec.fields.map((f) =>
        f.type === 'area' ? (
          <TextArea
            key={f.key}
            label={f.label}
            value={value(f)}
            error={errors[f.key]}
            onChange={(v) => set(f.key, v)}
          />
        ) : f.type === 'select' ? (
          <ChoiceField key={f.key} field={f} value={value(f)} onChange={(v) => set(f.key, v)} />
        ) : (
          <TextField
            key={f.key}
            label={f.label}
            type={f.type}
            value={value(f)}
            error={errors[f.key]}
            onChange={(e) => set(f.key, e.target.value)}
          />
        ),
      )}
      {failed ? (
        <div role="alert">
          <Banner tone="danger" title="This was not saved.">
            Your text is kept. Try again in a moment.
          </Banner>
        </div>
      ) : null}
      <div className="row">
        <Button variant="primary" onClick={() => void send()} disabled={busy}>
          {busy ? 'Sending' : spec.submit}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

/** Props of ResourcePage. */
export interface ResourcePageProps {
  spec: ResourceSpec;
  bare?: boolean;
  /**
   * A later-phase page: read-only, its actions shown but locked until the feature is built
   * (Decisions 22). Nothing is sent to the API.
   */
  locked?: boolean;
}

/** A list screen built from a spec: filters, numbers, rows and their commands. */
export function ResourcePage({ spec, bare, locked: lockedPage = false }: ResourcePageProps) {
  const q = useRows(spec.resource);
  const viewer = useViewer();
  // Locked by the page (a later-phase franchise page, task 41) or by the later-phase mode of the
  // staff and headquarters sample pages (task 43).
  const { locked: lockedMode } = useLaterPhaseMode();
  const locked = lockedPage || lockedMode;
  const client = useQueryClient();
  const [filter, setFilter] = useState('All');
  const [page, setPage] = useState(1);
  const [pending, setPending] = useState<{ row: ListRow; action: ActionSpec; key: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState('');
  const [noteError, setNoteError] = useState('');
  const create = spec.create;
  const canAdd = Boolean(!locked && create && viewer.permissions.includes(create.needs));

  const confirm = async () => {
    if (!pending || locked) return;
    if (pending.action.note && note.trim().length < 20) {
      setNoteError('Write at least one full sentence, 20 characters or more.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await api.runAction(
        spec.resource,
        pending.row.id,
        pending.action.id,
        pending.action.note ? { reason: note.trim() } : {},
        viewer,
        pending.key,
      );
      await client.invalidateQueries({ queryKey: ['rows', spec.resource] });
      setDone(pending.action.done);
      setPending(null);
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : 'We could not save this. Try again in a moment.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {bare ? null : <h1>{spec.title}</h1>}
      {bare ? null : <p className="hero-text">{spec.intro}</p>}
      {spec.rule ? (
        <Banner tone="info" title="How this works">
          {spec.rule}
        </Banner>
      ) : null}
      {done ? (
        <div role="status">
          <Banner tone="success" title={done}>
            The change is saved and recorded.
          </Banner>
        </div>
      ) : null}
      {locked && (spec.actions?.length || canAdd) ? (
        <p className="muted" id="locked-note">
          Actions are locked until this feature is built. You can look, but nothing here can be
          changed yet.
        </p>
      ) : null}
      {canAdd && create ? (
        <div>
          <Button
            variant="primary"
            disabled={locked}
            aria-describedby={locked ? 'locked-note' : undefined}
            onClick={() => setAdding(true)}
          >
            {create.button}
          </Button>
        </div>
      ) : null}
      {/* Related pages are links, not buttons: they go somewhere and do nothing (Design voice:
          buttons start with a verb and say what happens). */}
      {spec.links?.length ? (
        <nav aria-label="Related pages" className="row related-links">
          {spec.links.map((l) => (
            <a key={l.href} href={l.href}>
              {l.label}
            </a>
          ))}
        </nav>
      ) : null}
      {adding && create && !locked ? (
        <CreateDialog
          spec={create}
          resource={spec.resource}
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            setDone('Added.');
            void client.invalidateQueries({ queryKey: ['rows', spec.resource] });
          }}
        />
      ) : null}
      <QueryState q={q}>
        {(rows) => {
          const field = spec.filterField;
          const values = field
            ? [...new Set(rows.map((r) => String(r[field] ?? '')))].filter(Boolean)
            : [];
          const filtered =
            field && filter !== 'All' ? rows.filter((r) => String(r[field]) === filter) : rows;
          const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
          const current = Math.min(page, pageCount);
          const shown = filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
          const columns: DataTableColumn<ListRow>[] = spec.columns.map((c) => ({
            key: c.key,
            label: c.label,
            align: c.align ?? (c.kind === 'money' || c.kind === 'percent' ? 'right' : 'left'),
            render: (r) => cell(c, r),
          }));
          if (spec.actions?.length)
            columns.push({
              key: '_actions',
              label: 'Action',
              render: (r) => {
                // A later-phase page shows what it will offer, locked (Decisions 22).
                if (locked)
                  return <LockedAction labels={(spec.actions ?? []).map((a) => a.label)} />;
                const todo = spec.actions?.filter((a) => r.allowedActions.includes(a.id)) ?? [];
                if (todo.length === 0) {
                  const waitingOnOthers =
                    r.requestedById === viewer.personId && String(r.status).startsWith('Waiting');
                  return waitingOnOthers ? <span className="muted">You requested this</span> : '—';
                }
                return (
                  <span className="row">
                    {todo.map((a) => (
                      <Button
                        key={a.label}
                        variant="secondary"
                        disabled={locked}
                        aria-describedby={locked ? 'locked-note' : undefined}
                        onClick={() => {
                          if (locked) return;
                          setDone('');
                          setNote('');
                          setNoteError('');
                          setError('');
                          setPending({ row: r, action: a, key: crypto.randomUUID() });
                        }}
                      >
                        {a.label}
                      </Button>
                    ))}
                  </span>
                );
              },
            });
          return (
            <>
              {spec.stats?.length ? (
                <div className="row">
                  {spec.stats.map((s) => (
                    <StatTile
                      key={s.label}
                      label={s.label}
                      value={s.value(rows)}
                      note={s.note?.(rows)}
                      trend={s.trend}
                    />
                  ))}
                </div>
              ) : null}
              {field && values.length > 1 ? (
                <SegmentedControl
                  label={`Show by ${field}`}
                  options={['All', ...values]}
                  value={filter}
                  onChange={(v) => {
                    setFilter(v);
                    setPage(1);
                  }}
                />
              ) : null}
              {shown.length === 0 ? (
                <EmptyState title={spec.emptyTitle} text={spec.emptyText} />
              ) : (
                <>
                  <DataTable columns={columns} rows={shown} caption={spec.title} />
                  <Pagination page={current} pageCount={pageCount} onChange={setPage} />
                </>
              )}
            </>
          );
        }}
      </QueryState>
      <Dialog
        open={Boolean(pending)}
        title={pending?.action.title ?? ''}
        onClose={() => setPending(null)}
      >
        <p>{pending?.action.text}</p>
        {pending?.action.note ? (
          <TextArea label={pending.action.note} value={note} error={noteError} onChange={setNote} />
        ) : null}
        {error ? (
          <div role="alert">
            <Banner tone="danger" title="This was not saved.">
              {error}
            </Banner>
          </div>
        ) : null}
        <div className="row">
          <Button variant="primary" onClick={confirm} disabled={busy}>
            {busy ? 'Saving' : (pending?.action.label ?? 'Confirm')}
          </Button>
          <Button onClick={() => setPending(null)}>Cancel</Button>
        </div>
      </Dialog>
    </>
  );
}
