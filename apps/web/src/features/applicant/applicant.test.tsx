import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuthProvider } from '@/features/auth/AuthContext';
import { APPLY_PERMISSION } from '@/features/auth/permissions';
import { isUploadUrl, sendToStorage } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import { resetApplicantStore, setApplicantClock, setScanDelay } from '@/mocks/applicant';
import { CATALOG_IDS } from '@/mocks/catalog-data';
import { mockApi } from '@/mocks/server';
import { violations } from '@/test-utils/axe';
import { screenPrimaryButtons } from '@/test-utils/designRules';
import { signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { AppealPage } from './AppealPage';
import { ApplyPage } from './ApplyPage';
import { applyFieldError, REFUSALS, UNKNOWN_REFUSAL } from './messages';
import { nextPollDelay, POLL } from './useApplicant';
import { MyApplicationsPage } from './MyApplicationsPage';
import { OfferPage } from './OfferPage';
import { RegisterPage } from './RegisterPage';

const ROUTES = [
  { pattern: '/register', element: <RegisterPage /> },
  { pattern: '/application-status', element: <MyApplicationsPage /> },
  { pattern: '/apply/:id', element: <ApplyPage /> },
  { pattern: '/offer/:ref', element: <OfferPage /> },
  { pattern: '/appeal/:ref', element: <AppealPage /> },
];

function open(path: string, personId = 'p-applicant') {
  signInAs('student', { personId, permissions: [APPLY_PERMISSION] });
  const client = new QueryClient();
  return render(
    <AuthProvider>
      <QueryClientProvider client={client}>
        <TestRouter initial={path} routes={ROUTES} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

/** Focus moves in an effect after the render, so wait for it rather than read it at once. */
async function expectFocus(el: HTMLElement) {
  await waitFor(() => expect(el).toHaveFocus());
}

const pdf = (name = 'example-transcript.pdf') =>
  new File(['%PDF-1.7 example'], name, { type: 'application/pdf' });

/** Fills the first step with valid answers. */
async function fillDetails(country = 'Pakistan', birthDate = '2000-01-02') {
  await userEvent.selectOptions(await screen.findByLabelText('Country you live in'), country);
  await userEvent.type(screen.getByLabelText('Date of birth'), birthDate);
  await userEvent.type(
    screen.getByLabelText('Highest qualification you have finished'),
    'Secondary school certificate',
  );
  await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
  await screen.findByRole('heading', { name: 'Documents and identity', level: 1 });
}

async function uploadDocument(file = pdf()) {
  await userEvent.selectOptions(screen.getByLabelText('What is this document?'), 'transcript');
  // Choosing the file sends it at once, as the design's drop zone does.
  await userEvent.upload(screen.getByLabelText('Choose a file'), file);
}

const CONSENT = 'I have read and accept the privacy notice.';

async function toReview() {
  await userEvent.click(await screen.findByLabelText(CONSENT));
  await screen.findByText('Read the privacy notice');
  await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
  await screen.findByRole('heading', { name: 'Check and send', level: 1 });
}

// Ages and dates never depend on the day the tests run (tests rule: inject a clock).
beforeEach(() => {
  setApplicantClock(() => new Date('2026-12-21T10:00:00Z'));
  setScanDelay(50);
});

afterEach(() => {
  resetApplicantStore();
  sessionStorage.clear();
  localStorage.clear();
});

describe('register (task 2, IDN-3)', () => {
  it('asks for names only, never an email, and lists every problem in a focused summary', async () => {
    open('/register', 'p-newcomer');
    await screen.findByRole('heading', { name: 'Create your account' });
    expect(screen.queryByLabelText(/email/i)).toBeNull();
    // The navy panel says what happens after registering, not the sign-in promises.
    expect(screen.getByRole('complementary', { name: 'What happens next' })).toHaveTextContent(
      'A person checks every document and decision',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save my name' }));
    const summary = await screen.findByRole('group', { name: 'Check these answers' });
    await expectFocus(summary);
    const link = within(summary).getByRole('link', { name: /given name/ });
    expect(link).toHaveAttribute('href', '#register-given-name');
    expect(screen.getByLabelText('Given name')).toHaveAttribute('aria-invalid', 'true');
    await userEvent.click(link);
    await waitFor(() => expect(screen.getByLabelText('Given name')).toHaveFocus());
  });

  it('finishes the account, after which the applicant can apply', async () => {
    open('/register', 'p-newcomer');
    await userEvent.type(await screen.findByLabelText('Given name'), 'Example');
    await userEvent.type(screen.getByLabelText('Family name'), 'Newcomer');
    await userEvent.click(screen.getByRole('button', { name: 'Save my name' }));
    await expectFocus(await screen.findByRole('heading', { name: 'Your account is ready' }));
    await expect(mockApi.myApplications()).resolves.toEqual([]);
  });

  it('sends a person who has not registered to the register page first', async () => {
    open('/application-status', 'p-newcomer');
    expect(await screen.findByRole('link', { name: 'Create my account' })).toHaveAttribute(
      'href',
      '/register?next=%2Fapplication-status',
    );
  });
});

describe('your applications (CMS-ADM-04)', () => {
  it('puts the offer reply first and offers an appeal only where the server allows it', async () => {
    open('/application-status');
    const next = await screen.findByRole('region', { name: 'Up next' });
    expect(
      within(next).getByText('Reply to your offer for BSc Computer Science'),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Not offered a place').length).toBeGreaterThanOrEqual(2);
    expect(
      screen.getByText(/Your appeal was not upheld: the decision stays\. Reason:/),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Appeal this decision' })).toHaveLength(1);
    expect(screen.queryByText(/reference/i)).toBeNull();
    // CMS-ADM-04: a refusal comes with its reason.
    expect(screen.getByText(/do not show a bachelor degree/)).toBeInTheDocument();
  });

  it('never shows another applicant their applications (task 24: 404, not 403)', async () => {
    signInAs('student', { personId: 'p-student', permissions: [APPLY_PERMISSION] });
    await expect(mockApi.myApplication('a-3f9a2c')).rejects.toMatchObject({ status: 404 });
    await expect(mockApi.offer('a-3f9a2c')).rejects.toMatchObject({ status: 404 });
  });
});

// Whole journeys with several mock round trips: give a loaded CI machine time.
describe('apply (CMS-ADM-02)', { timeout: 60_000 }, () => {
  it('says what to fix next to each field and in the summary, and stays on the step', async () => {
    open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
    await userEvent.click(await screen.findByRole('button', { name: 'Save and continue' }));
    const summary = await screen.findByRole('group', { name: 'Check these answers' });
    expect(within(summary).getAllByRole('link')).toHaveLength(3);
    expect(screen.getByLabelText('Country you live in')).toHaveAttribute('aria-invalid', 'true');
    const steps = screen.getByRole('list', { name: 'Application steps' });
    expect(
      within(steps)
        .getByText(/About you/)
        .closest('li'),
    ).toHaveAttribute('aria-current', 'step');
  });

  it('runs the whole journey on the mock server and keeps no answers in browser storage', async () => {
    open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
    expect(screen.queryByLabelText(/email/i)).toBeNull();
    await fillDetails();
    await expectFocus(screen.getByRole('heading', { name: 'Documents and identity', level: 1 }));
    await uploadDocument();
    expect(await screen.findByText('Uploaded, waiting for check')).toBeInTheDocument();
    expect(await screen.findByText('Checked', {}, { timeout: 10_000 })).toBeInTheDocument();
    await toReview();
    expect(screen.getByText('Secondary school certificate')).toBeInTheDocument();
    expect(screenPrimaryButtons()).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Send my application' }));
    await expectFocus(await screen.findByRole('heading', { name: 'We have your application' }));
    expect(screen.getByText(/Application APP-/)).toBeInTheDocument();

    // Decisions 17: the draft lives only on the server and in memory. The only stored entry is the
    // mock-mode preview session, which holds no answers.
    const stored = [localStorage, sessionStorage].flatMap((s) =>
      Object.keys(s).map((k) => `${k}=${s.getItem(k)}`),
    );
    expect(stored.map((e) => e.split('=')[0])).toEqual(['ivu-session']);
    for (const typed of [
      '2000-01-02',
      'Secondary school certificate',
      'example-transcript.pdf',
      'PK',
    ])
      expect(stored.join('\n')).not.toContain(typed);
  });

  it('continues the saved draft after a reload instead of starting a second one', async () => {
    const first = open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
    await fillDetails();
    first.unmount();
    open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
    expect(await screen.findByLabelText('Country you live in')).toHaveValue('PK');
    const mine = await mockApi.myApplications();
    expect(mine.filter((a) => a.status === 'draft')).toHaveLength(1);
  });

  it('SEC-05: shows a file that failed the virus check as not accepted and does not move on', async () => {
    open(`/apply/${CATALOG_IDS.mscDs}`, 'p-student');
    await fillDetails();
    await uploadDocument(pdf('eicar-test.pdf'));
    expect(await screen.findByText('Not accepted', {}, { timeout: 10_000 })).toBeInTheDocument();
    expect(screen.getByText(/Our virus check found a problem/)).toBeInTheDocument();
    await userEvent.click(await screen.findByLabelText(CONSENT));
    await screen.findByText('Read the privacy notice');
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    expect(await screen.findByRole('group', { name: 'Check these answers' })).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Documents and identity', level: 1 }),
    ).toBeInTheDocument();
  });

  it('refuses a file type other than PDF, PNG or JPEG before sending it', async () => {
    open(`/apply/${CATALOG_IDS.mscDs}`, 'p-student');
    await fillDetails();
    await userEvent.selectOptions(screen.getByLabelText('What is this document?'), 'transcript');
    await userEvent.upload(
      screen.getByLabelText('Choose a file'),
      new File(['x'], 'notes.txt', { type: 'text/plain' }),
      { applyAccept: false },
    );
    expect(await screen.findAllByText('Upload a PDF, PNG or JPEG file.')).not.toHaveLength(0);
  });

  it('CMS-ADM-02: offers an accessible alternative to uploading and asks how', async () => {
    open(`/apply/${CATALOG_IDS.mscDs}`, 'p-student');
    await fillDetails();
    await userEvent.click(await screen.findByLabelText(CONSENT));
    await screen.findByText('Read the privacy notice');
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    expect(await screen.findAllByText(/Add at least one document/)).not.toHaveLength(0);
    await userEvent.click(screen.getByLabelText(/Video call with an admissions officer/));
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    await screen.findByRole('heading', { name: 'Check and send', level: 1 });
    expect(screen.getByText('An officer will check them in a video call')).toBeInTheDocument();
  });

  it('REG-01: shows the server reason when the country is not approved for enrolment', async () => {
    open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
    await fillDetails('Qatar');
    await uploadDocument();
    await screen.findByText('Checked', {}, { timeout: 10_000 });
    await toReview();
    await userEvent.click(screen.getByRole('button', { name: 'Send my application' }));
    expect(
      await screen.findByText(REFUSALS['admissions.country_not_approved']!.title),
    ).toBeInTheDocument();
  });

  it('REG-02: shows the server reason when the programme is not authorised', async () => {
    open(`/apply/${CATALOG_IDS.lapsed}`, 'p-student');
    await fillDetails();
    await uploadDocument();
    await screen.findByText('Checked', {}, { timeout: 10_000 });
    await toReview();
    await userEvent.click(screen.getByRole('button', { name: 'Send my application' }));
    expect(
      await screen.findByText(REFUSALS['admissions.program_not_authorized']!.title),
    ).toBeInTheDocument();
  });

  it('task 24: refuses an applicant under 18 with a clear message', async () => {
    open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
    await fillDetails('Pakistan', '2015-01-01');
    await uploadDocument();
    await screen.findByText('Checked', {}, { timeout: 10_000 });
    await toReview();
    await userEvent.click(screen.getByRole('button', { name: 'Send my application' }));
    expect(await screen.findByText('You must be 18 or older to apply.')).toBeInTheDocument();
  });

  it('lets the server refuse a second application for the same intake', async () => {
    open(`/apply/${CATALOG_IDS.bscCs}`);
    await userEvent.selectOptions(await screen.findByLabelText('Country you live in'), 'Pakistan');
    await userEvent.type(screen.getByLabelText('Date of birth'), '2000-01-02');
    await userEvent.type(
      screen.getByLabelText('Highest qualification you have finished'),
      'Secondary school certificate',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    expect(
      await screen.findByText(REFUSALS['admissions.application_exists']!.title),
    ).toBeInTheDocument();
  });

  it('HEF-01: shows the server reason when the handling franchise cannot enrol', async () => {
    open(`/apply/${CATALOG_IDS.mscDs}`, 'p-student');
    await fillDetails();
    await userEvent.click(screen.getByLabelText(/Send copies by post/));
    await toReview();
    await userEvent.click(screen.getByRole('button', { name: 'Send my application' }));
    expect(
      await screen.findByText(REFUSALS['admissions.franchise_not_active']!.title),
    ).toBeInTheDocument();
  });

  it('reaches the server for a country not in the list, and shows its reason (REG-01)', async () => {
    open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
    await fillDetails('Another country');
    await uploadDocument();
    await screen.findByText('Checked', {}, { timeout: 10_000 });
    await toReview();
    await userEvent.click(screen.getByRole('button', { name: 'Send my application' }));
    expect(
      await screen.findByText(REFUSALS['admissions.country_not_approved']!.title),
    ).toBeInTheDocument();
  });

  it('never asks to change answers for a refusal it does not know', async () => {
    signInAs('student', { personId: 'p-student', permissions: [APPLY_PERMISSION] });
    const original = mockApi.submitApplication;
    mockApi.submitApplication = async () => {
      throw new ApiError(422, 'Some answers need a change.', 'compliance.enrollment.denied');
    };
    try {
      open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
      await fillDetails();
      await uploadDocument();
      await screen.findByText('Checked', {}, { timeout: 10_000 });
      await toReview();
      await userEvent.click(screen.getByRole('button', { name: 'Send my application' }));
      expect(await screen.findByText(UNKNOWN_REFUSAL.title)).toBeInTheDocument();
      expect(screen.queryByText(/Some answers need a change/)).toBeNull();
    } finally {
      mockApi.submitApplication = original;
    }
  });

  it('shows the full notice text before the applicant accepts it (GDPR Art. 13)', async () => {
    open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
    await fillDetails();
    expect(await screen.findByText(/We use your application only to decide on it/)).toBeVisible();
    expect(screen.getByLabelText(CONSENT)).toBeInTheDocument();
  });

  it('never lets the applicant continue when the notice text cannot be read', async () => {
    const original = mockApi.consentNotice;
    mockApi.consentNotice = async () => {
      throw new ApiError(404, 'We could not find this.');
    };
    try {
      open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
      await fillDetails();
      expect(await screen.findByRole('button', { name: 'Save and continue' })).toBeDisabled();
    } finally {
      mockApi.consentNotice = original;
    }
  });

  it('keeps the specific message when the server refuses a file as too large', async () => {
    const original = mockApi.attachDocument;
    mockApi.attachDocument = async () => {
      throw new ApiError(413, 'This file is too large. Choose a smaller file and try again.');
    };
    try {
      open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
      await fillDetails();
      await uploadDocument();
      expect(await screen.findByText(/This file is too large/)).toBeInTheDocument();
      expect(screen.queryByText(UNKNOWN_REFUSAL.title)).toBeNull();
    } finally {
      mockApi.attachDocument = original;
    }
  });

  it('uploads the same file again as a new document after removing it', async () => {
    open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
    await fillDetails();
    await uploadDocument();
    await screen.findByText('Checked', {}, { timeout: 10_000 });
    await userEvent.click(screen.getByRole('button', { name: /Remove/ }));
    await waitFor(() => expect(screen.queryByText('Checked')).toBeNull());
    await uploadDocument();
    expect(await screen.findByText('Checked', {}, { timeout: 10_000 })).toBeInTheDocument();
    const [draft] = (await mockApi.myApplications()).filter((a) => a.status === 'draft');
    expect(draft?.documents).toHaveLength(1);
  });

  it('maps the refused fields of an incomplete submission to their step and field', () => {
    expect(applyFieldError({ path: 'formAnswers.birthDate', code: 'required' })).toMatchObject({
      step: 1,
      fieldId: 'apply-birth-date',
    });
    expect(applyFieldError({ path: 'documents', code: 'scan_pending' })?.message).toMatch(
      /virus check/,
    );
    expect(applyFieldError({ path: 'consent', code: 'required' })?.step).toBe(2);
    expect(applyFieldError({ path: 'somethingElse', code: 'required' })).toBeUndefined();
  });

  it('the server refuses an incomplete application with its missing fields (CMS-ADM-02)', async () => {
    signInAs('student', { personId: 'p-student', permissions: [APPLY_PERMISSION] });
    const draft = await mockApi.startDraft(CATALOG_IDS.mscDs, 'k-start');
    await expect(mockApi.submitApplication(draft.id, 'k-submit')).rejects.toMatchObject({
      status: 422,
      code: 'admissions.application_incomplete',
      fields: expect.arrayContaining([
        { path: 'formAnswers.countryOfResidence', code: 'required' },
        { path: 'documents', code: 'required' },
        { path: 'consent', code: 'required' },
      ]),
    });
  });
});

describe('offer reply (CMS-ADM-04, task 27)', () => {
  it('offers accept and decline only: the waiting list is for staff', async () => {
    open('/offer/a-3f9a2c');
    await screen.findByRole('heading', { name: /We would like to offer you a place/ });
    expect(screen.getByRole('button', { name: 'Accept my offer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText(/waiting list/i)).toBeNull();
    // Page 18: "Your application" beside the offer, with the reply waiting for the applicant.
    expect(await screen.findByText('Waiting for you')).toBeInTheDocument();
    expect(
      screen.getByText('Send your final school certificate before your first class.'),
    ).toBeInTheDocument();
  });

  it('confirms before sending, then says what happens next', async () => {
    open('/offer/a-3f9a2c');
    await userEvent.click(await screen.findByRole('button', { name: 'Accept my offer' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send my reply' }));
    await expectFocus(await screen.findByRole('heading', { name: 'You have accepted your place' }));
  });

  it('a declined offer ends the application for good (owner decision 2026-12-22)', async () => {
    signInAs('student', { personId: 'p-applicant', permissions: [APPLY_PERMISSION] });
    await mockApi.replyToOffer('a-3f9a2c', 'o-3f9a2c', 'decline', 'decline-key');
    const app = await mockApi.myApplication('a-3f9a2c');
    expect(app.status).toBe('declined');
    expect(app.allowedActions).toEqual([]);
    await expect(mockApi.startDraft(CATALOG_IDS.bscCs, 'again')).rejects.toMatchObject({
      code: 'admissions.application_exists',
    });
  });

  it('a second acceptance with the same key returns the first result', async () => {
    signInAs('student', { personId: 'p-applicant', permissions: [APPLY_PERMISSION] });
    const first = await mockApi.replyToOffer('a-3f9a2c', 'o-3f9a2c', 'accept', 'same-key');
    const again = await mockApi.replyToOffer('a-3f9a2c', 'o-3f9a2c', 'accept', 'same-key');
    expect(again).toEqual(first);
    await expect(
      mockApi.replyToOffer('a-3f9a2c', 'o-3f9a2c', 'decline', 'other-key'),
    ).rejects.toMatchObject({
      status: 409,
    });
  });
});

describe('appeal (CMS-ADM-04)', () => {
  it('asks for reasons, then confirms the appeal and closes it to a second one', async () => {
    open('/appeal/a-7k2m94');
    await userEvent.type(
      await screen.findByLabelText('Why do you think the decision is wrong?'),
      'Too short',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Send my appeal' }));
    await expectFocus(await screen.findByRole('group', { name: 'Check these answers' }));
    await userEvent.type(
      screen.getByLabelText('Why do you think the decision is wrong?'),
      ' because my certificate was not read.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Send my appeal' }));
    await expectFocus(await screen.findByRole('heading', { name: 'We have your appeal' }));
    const app = await mockApi.myApplication('a-7k2m94');
    expect(app.allowedActions).not.toContain('appeal');
  });

  it('shows a decided appeal with its outcome and reason (CMS-ADM-04)', async () => {
    open('/appeal/a-9q4w2e');
    expect(
      await screen.findByText('Your appeal was not upheld: the decision stays.'),
    ).toBeInTheDocument();
    expect(screen.getByText(/The intake was full/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('shows no appeal form where the server allows none', async () => {
    open('/appeal/a-3f9a2c');
    expect(await screen.findByText('There is no decision to appeal.')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('the virus-check poll (security review)', () => {
  it('stops asking once a poll fails, and says the check is slow', async () => {
    const original = mockApi.myApplication;
    mockApi.myApplication = async () => {
      throw new ApiError(429, 'Too many requests.');
    };
    try {
      open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
      await fillDetails();
      await uploadDocument();
      expect(
        await screen.findByText('The virus check is taking longer than usual.'),
      ).toBeInTheDocument();
      expect(screen.getByText('Uploaded, waiting for check')).toBeInTheDocument();
    } finally {
      mockApi.myApplication = original;
    }
  });

  it('backs off to at most 15 seconds and has a two-minute limit', () => {
    expect(nextPollDelay(POLL.firstMs)).toBe(2000);
    expect(nextPollDelay(8000)).toBe(POLL.maxMs);
    expect(nextPollDelay(POLL.maxMs)).toBe(POLL.maxMs);
    expect(POLL.limitMs).toBe(120_000);
  });
});

describe('uploads outside mock mode (task 6)', () => {
  it('never offers an identity document upload: academic evidence only (task 6 (e))', async () => {
    open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
    await fillDetails();
    const kinds = within(screen.getByLabelText('What is this document?'))
      .getAllByRole('option')
      .map((o) => o.getAttribute('value'));
    expect(kinds).not.toContain('id');
    expect(screen.queryByText('Identity document')).toBeNull();
    signInAs('student', { personId: 'p-student', permissions: [APPLY_PERMISSION] });
    const [draft] = (await mockApi.myApplications()).filter((a) => a.status === 'draft');
    await expect(
      mockApi.attachDocument(
        draft!.id,
        { kind: 'id', file: pdf(), contentType: 'application/pdf', sha256: 'a'.repeat(64) },
        'k-id',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('accepts an upload URL only under the configured bucket URL', () => {
    const base = 'https://ivu-files.s3.example.com/uploads';
    expect(isUploadUrl('https://ivu-files.s3.example.com/uploads', base)).toBe(true);
    expect(isUploadUrl('https://ivu-files.s3.example.com/uploads/x', base)).toBe(true);
    expect(isUploadUrl('https://ivu-files.s3.example.com/uploads-other', base)).toBe(false);
    expect(isUploadUrl('https://ivu-files.s3.example.com/attacker-bucket', base)).toBe(false);
    expect(isUploadUrl('https://elsewhere.example.com/uploads', base)).toBe(false);
    expect(isUploadUrl('https://ivu-files.s3.example.com/uploads', undefined)).toBe(false);
  });

  it('never sends bytes to an origin that is not the configured upload origin', async () => {
    await expect(
      sendToStorage(
        {
          method: 'POST',
          url: 'https://elsewhere.example.com/bucket',
          fields: {},
          expiresAt: '2027-01-01T00:00:00Z',
        },
        pdf(),
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('accessibility of the applicant journey (WCAG 2.2 AA, automated part)', () => {
  it.each([
    ['register', '/register', 'Create your account'],
    ['your applications', '/application-status', 'Your applications'],
    ['apply', `/apply/${CATALOG_IDS.lapsed}`, 'About you'],
    ['offer', '/offer/a-3f9a2c', /We would like to offer you a place/],
    ['appeal', '/appeal/a-7k2m94', 'Appeal the decision'],
  ])('%s has no automated violations', async (_name, path, heading) => {
    const { container } = open(path);
    await screen.findByRole('heading', { name: heading, level: 1 });
    expect(await violations(container)).toEqual([]);
  });

  it('apply with errors shown has no automated violations', async () => {
    const { container } = open(`/apply/${CATALOG_IDS.bscCs}`, 'p-student');
    await userEvent.click(await screen.findByRole('button', { name: 'Save and continue' }));
    await screen.findByRole('group', { name: 'Check these answers' });
    expect(await violations(container)).toEqual([]);
  });
});
