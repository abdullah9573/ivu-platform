'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { AIBadge, Avatar, Banner, Button, Dialog, TextField, useToast } from '@/design-system';
import { initialsOf } from '@/features/auth/identity';
import { useViewer } from '@/features/auth/useViewer';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { api, ApiError } from '@/lib/api';
import type { StudentRecord } from '@/lib/contracts/student';
import { viewerTimeZone } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { OWN_KEY, useMyPrograms, useMyRecord } from '@/lib/useApi';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';

/** The personal details dialog: identity to read, the emergency contact to edit (CMS-SIS-01). */
function PersonalDetails({ record, onDone }: { record: StudentRecord; onDone: () => void }) {
  const viewer = useViewer();
  const client = useQueryClient();
  const toast = useToast();
  const keyFor = useIdempotencyKey();
  const [name, setName] = useState(record.emergencyContact?.name ?? '');
  const [relationship, setRelationship] = useState(record.emergencyContact?.relationship ?? '');
  const [phone, setPhone] = useState(record.emergencyContact?.phone ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const body = { name, relationship, phone, rowVersion: record.rowVersion };
    setBusy(true);
    setError('');
    try {
      await api.saveEmergencyContact(body, viewer, keyFor(body));
      await client.invalidateQueries({ queryKey: [OWN_KEY, viewer.personId, 'record'] });
      toast('Emergency contact saved.');
      onDone();
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : 'We could not save this. Try again in a moment.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="app-group"
      aria-label="Personal details"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <dl className="facts">
        {record.displayName ? (
          <div>
            <dt>Name</dt>
            <dd>{record.displayName}</dd>
          </div>
        ) : null}
        {record.email ? (
          <div>
            <dt>Email</dt>
            <dd>{record.email}</dd>
          </div>
        ) : null}
      </dl>
      {/* The sign-in email is never changed by the student here (IDN-12). */}
      <p className="muted">
        Your email is how you sign in. To change it or your name, contact support. We check these
        against your records.
      </p>
      <h3>Emergency contact</h3>
      <p className="muted">We contact this person only in an emergency.</p>
      {error ? (
        <Banner tone="danger" title="We could not save your emergency contact.">
          {error}
        </Banner>
      ) : null}
      <TextField
        label="Name"
        autoComplete="off"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <TextField
        label="Relationship to you"
        hint="For example parent, partner or friend"
        autoComplete="off"
        value={relationship}
        onChange={(e) => setRelationship(e.target.value)}
      />
      <TextField
        label="Phone number"
        type="tel"
        hint="With country code, like +10000000000"
        autoComplete="off"
        value={phone}
        onChange={(e) => setPhone(e.target.value)}
      />
      <div>
        <Button variant="primary" type="submit" disabled={busy}>
          Save emergency contact
        </Button>
      </div>
    </form>
  );
}

/** One settings row: a label and hint on the left, its control on the right. */
function SettingRow({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="setting-row">
      <div>
        <strong>{title}</strong>
        {hint ? <p className="muted">{hint}</p> : null}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  );
}

/** A tick box of a setting that is not built yet: shown, not changeable. */
function LockedCheck({ label }: { label: string }) {
  return <input type="checkbox" aria-label={label} disabled className="locked-check" />;
}

/** A link of a setting that is not built yet. */
function LockedLink({ children }: { children: ReactNode }) {
  return (
    <span className="locked" aria-disabled="true">
      {children}
    </span>
  );
}

/** Said at the top of each settings group the pilot does not build yet. */
function Coming({
  text = 'These settings are coming. You cannot change them yet.',
}: {
  text?: string;
}) {
  return <p className="muted locked-note">{text}</p>;
}

const SECTIONS = [
  ['accessibility', 'Accessibility'],
  ['notifications', 'Notifications'],
  ['language', 'Language and time'],
  ['tutor-memory', 'AI tutor memory'],
  ['security', 'Sign-in and security'],
  ['privacy', 'Privacy and my data'],
] as const;

/** Sample memory for the preview only; a person's own page never shows it outside mock mode. */
const SAMPLE_MEMORY = [
  'Prefers simple examples before formulas',
  'Finds recursion difficult; practising it',
];

/**
 * Profile and settings (03-student-portal page 08). The pilot builds the personal details and the
 * emergency contact (CMS-SIS-01, task 28); the settings groups keep the design's layout and stay
 * locked until their features are built.
 */
export function ProfilePage({ laterPhase = showLaterPhaseData() }: { laterPhase?: boolean }) {
  const record = useMyRecord();
  const programs = useMyPrograms();
  const [editing, setEditing] = useState(false);
  const program = programs.data?.find((p) => p.status === 'active') ?? programs.data?.[0];
  return (
    <QueryState q={record}>
      {(r) => (
        <>
          <header className="profile-head">
            <Avatar
              initials={initialsOf(r.displayName)}
              name={r.displayName || 'Your profile'}
              size={80}
            />
            <div>
              <h1>{r.displayName || 'Your profile'}</h1>
              <p className="muted">
                Student number {r.studentNumber}
                {program ? (
                  <>
                    {' · '}
                    <a href="/app/programme">{program.programName}</a>
                    {program.enrolledVia ? ` · ${program.enrolledVia}` : null}
                  </>
                ) : null}
              </p>
            </div>
            <Button onClick={() => setEditing(true)}>Edit personal details</Button>
          </header>
          <Dialog open={editing} title="Personal details" onClose={() => setEditing(false)}>
            <PersonalDetails key={r.rowVersion} record={r} onDone={() => setEditing(false)} />
          </Dialog>
          <div className="settings-layout">
            <nav className="settings-nav" aria-label="Settings">
              <ul>
                {SECTIONS.map(([id, label]) => (
                  <li key={id}>
                    <a href={`#${id}`}>{label}</a>
                  </li>
                ))}
              </ul>
            </nav>
            <div className="settings-body">
              <section id="accessibility" className="app-group" aria-labelledby="acc-h">
                <h2 id="acc-h">Accessibility</h2>
                <Coming text="These settings are coming. For now, use Text size at the top of every page." />
                <fieldset className="ivu-radio text-size-choice">
                  <legend>Text size</legend>
                  {['Standard', 'Large', 'Extra large'].map((s) => (
                    <label
                      key={s}
                      className="ivu-check ivu-radio-row"
                      data-checked={s === 'Standard'}
                    >
                      <input
                        type="radio"
                        name="text-size"
                        disabled
                        defaultChecked={s === 'Standard'}
                      />
                      <span>{s}</span>
                    </label>
                  ))}
                </fieldset>
                <SettingRow title="High contrast colours" hint="Darker text and stronger borders">
                  <LockedCheck label="High contrast colours" />
                </SettingRow>
                <SettingRow title="Captions always on" hint="For live classes and recorded lessons">
                  <LockedCheck label="Captions always on" />
                </SettingRow>
                <SettingRow title="Reduce movement" hint="Turns off animations">
                  <LockedCheck label="Reduce movement" />
                </SettingRow>
                <SettingRow title="Exam adjustments" hint="Shown here when this setting opens">
                  <LockedLink>Request a change</LockedLink>
                </SettingRow>
              </section>

              <section id="notifications" className="app-group" aria-labelledby="not-h">
                <h2 id="not-h">Notifications</h2>
                <Coming text="These settings are coming. Your current choices show here when they open." />
                <table className="ivu-table settings-matrix">
                  <caption className="ivu-visually-hidden">Notification channels</caption>
                  <thead>
                    <tr>
                      <th scope="col">Tell me about</th>
                      <th scope="col">Email</th>
                      <th scope="col">App</th>
                      <th scope="col">SMS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[
                      'Classes starting soon',
                      'Deadlines',
                      'New grades and feedback',
                      'Payments due',
                    ].map((topic) => (
                      <tr key={topic}>
                        <th scope="row">{topic}</th>
                        {['Email', 'App', 'SMS'].map((ch) => (
                          <td key={ch}>
                            <LockedCheck label={`${topic} by ${ch}`} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>

              <section id="language" className="app-group" aria-labelledby="lang-h">
                <h2 id="lang-h">Language and time</h2>
                <Coming />
                <SettingRow title="Language" hint="English">
                  <LockedLink>Change</LockedLink>
                </SettingRow>
                <SettingRow title="Time zone" hint={`${viewerTimeZone()}, from this device`}>
                  <LockedLink>Change</LockedLink>
                </SettingRow>
              </section>

              <section id="tutor-memory" className="app-group" aria-labelledby="mem-h">
                <h2 id="mem-h">
                  AI tutor memory <AIBadge>Only you can see this</AIBadge>
                </h2>
                <p>
                  Your tutor remembers a few things so it can help you better. It never shares them
                  with other students.
                </p>
                <Coming text="The AI tutor is coming. You cannot change its memory yet." />
                {laterPhase ? (
                  SAMPLE_MEMORY.map((m) => (
                    <SettingRow key={m} title={m}>
                      <Button disabled>Remove</Button>
                    </SettingRow>
                  ))
                ) : (
                  <p className="muted">Nothing remembered yet.</p>
                )}
                <div>
                  <Button variant="danger" disabled>
                    Clear all tutor memory
                  </Button>
                </div>
              </section>

              <section id="security" className="app-group" aria-labelledby="sec-h">
                <h2 id="sec-h">Sign-in and security</h2>
                <Coming text="Your sign-in account manages these. Links to it are coming." />
                <SettingRow title="Two-step sign-in" hint="Set up with your sign-in account">
                  <LockedLink>Manage</LockedLink>
                </SettingRow>
                <SettingRow title="Signed-in devices" hint="This device">
                  <LockedLink>Sign out other devices</LockedLink>
                </SettingRow>
                <SettingRow title="Password">
                  <LockedLink>Change password</LockedLink>
                </SettingRow>
              </section>

              <section id="privacy" className="app-group" aria-labelledby="priv-h">
                <h2 id="priv-h">Privacy and my data</h2>
                <Coming />
                <SettingRow title="A copy of your data" hint="Ask for everything we hold about you">
                  <LockedLink>Ask for a copy</LockedLink>
                </SettingRow>
              </section>
            </div>
          </div>
        </>
      )}
    </QueryState>
  );
}
