import {
  catalogSearchWords,
  MAX_PUBLIC_CATALOG_PAGE_SIZE,
  PublicCatalogEntryDetailSchema,
  PublicCatalogFiltersSchema,
  PublicCatalogPageSchema,
} from '@ivu/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/features/auth/AuthContext';
import { APPLY_PERMISSION } from '@/features/auth/permissions';
import { ApplyPage } from '@/features/applicant/ApplyPage';
import { MyApplicationsPage } from '@/features/applicant/MyApplicationsPage';
import { FranchisePage, NewsPage, PoliciesPage } from '@/features/public/PublicPages';
import { configureApiAuth, liveApi } from '@/lib/api';
import { resetApplicantStore } from '@/mocks/applicant';
import { CATALOG_IDS, catalogEntries } from '@/mocks/catalog-data';
import { mockApi, resetMockStore } from '@/mocks/server';
import { violations } from '@/test-utils/axe';
import { screenPrimaryButtons } from '@/test-utils/designRules';
import { signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { EnquiryPage } from './EnquiryPage';
import { canApply, formatCredits, formatDuration } from './labels';
import { ProgrammeDetailPage } from './ProgrammeDetailPage';
import { ProgrammesPage } from './ProgrammesPage';

const ROUTES = [
  { pattern: '/programmes', element: <ProgrammesPage /> },
  { pattern: '/programmes/:id', element: <ProgrammeDetailPage /> },
  { pattern: '/enquire', element: <EnquiryPage /> },
  { pattern: '/apply/:id', element: <ApplyPage /> },
  { pattern: '/application-status', element: <MyApplicationsPage /> },
];

function open(path: string, extra: ReactNode = null) {
  return render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={path} routes={ROUTES} />
        {extra}
      </QueryClientProvider>
    </AuthProvider>,
  );
}

beforeEach(() => {
  resetMockStore();
  resetApplicantStore();
});

describe('preview catalog data matches the task 22 contracts exactly', () => {
  it('parses every entry with the detail schema and every page with the page schema', async () => {
    for (const e of catalogEntries) PublicCatalogEntryDetailSchema.parse(e);
    const first = await mockApi.publicCatalog();
    PublicCatalogPageSchema.parse(first);
    expect(first.items).toHaveLength(10);
    expect(first.nextCursor).not.toBeNull();
    const second = await mockApi.publicCatalog({ cursor: first.nextCursor ?? '' });
    PublicCatalogPageSchema.parse(second);
    expect(second.nextCursor).toBeNull();
    const ids = [...first.items, ...second.items].map((e) => e.id);
    expect(ids).toEqual([...catalogEntries.map((e) => e.id)].sort());
  });

  it('refuses a page size above the cap with 400 instead of cutting it', async () => {
    await expect(
      mockApi.publicCatalog({ limit: MAX_PUBLIC_CATALOG_PAGE_SIZE + 1 }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('filters by the student country', async () => {
    const page = await mockApi.publicCatalog({ country: 'AE', limit: 20 });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((e) => e.countryCode === 'AE')).toBe(true);
  });

  it('filters by level, subject, study mode and name words as the API does (task 22b)', async () => {
    const all = await mockApi.publicCatalog({ limit: 20 });
    const ug = await mockApi.publicCatalog({ limit: 20, levels: ['ug'], modes: ['online'] });
    expect(ug.items.length).toBeGreaterThan(0);
    expect(ug.items.length).toBeLessThan(all.items.length);
    expect(ug.items.every((e) => e.program.level === 'ug' && e.deliveryMode === 'online')).toBe(
      true,
    );
    const subjects = await mockApi.publicCatalog({
      limit: 20,
      subjects: ['computing', 'education'],
    });
    expect(
      subjects.items.every((e) =>
        ['computing', 'education'].includes(e.program.subject?.code ?? ''),
      ),
    ).toBe(true);
    // Every word must start a word of the programme name.
    const words = await mockApi.publicCatalog({ limit: 20, q: 'data sci' });
    expect(words.items.map((e) => e.program.name).sort()).toEqual([
      'BSc (Hons) Data Science and Artificial Intelligence',
      'MSc Data Science',
    ]);
    expect((await mockApi.publicCatalog({ limit: 20, q: 'ata' })).items).toEqual([]);
  });

  it('lists the markets and subjects in the filters contract shape (task 22b)', async () => {
    const filters = PublicCatalogFiltersSchema.parse(await mockApi.publicCatalogFilters());
    expect(filters.countries).toEqual(['AE', 'GB', 'PK']);
    expect(filters.subjects.map((s) => s.name)).toEqual([
      'Business and Management',
      'Computer Science',
      'Data Science and AI',
      'Education',
    ]);
  });

  it('answers 404 for an entry it does not publish', async () => {
    await expect(
      mockApi.publicCatalogEntry('00000000-0000-4000-8000-0000000000ff'),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('labels', () => {
  it('writes lengths and credits in words', () => {
    expect(formatDuration(48)).toBe('4 years');
    expect(formatDuration(3)).toBe('3 months');
    expect(formatDuration(18)).toBe('1 year 6 months');
    expect(formatCredits(13000, 'credit_hours')).toBe('130 credit hours');
    expect(formatCredits(150, 'ects')).toBe('1.5 ects');
  });

  it('offers Apply only for an open entry with an approved authorization (Decisions 16)', () => {
    const open = catalogEntries.find((e) => e.id === CATALOG_IDS.bscCs);
    const closed = catalogEntries.find((e) => e.id === CATALOG_IDS.certAi);
    expect(open && canApply(open)).toBe(true);
    expect(closed && canApply(closed)).toBe(false);
    if (open) expect(canApply({ ...open, recognition: null })).toBe(false);
  });
});

describe('programme catalogue (page 04)', () => {
  it('lists the first page, says which are not open, and loads more with focus on the first new one', async () => {
    open('/programmes');
    expect(
      await screen.findByRole('link', { name: 'Certificate in Applied AI' }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /BSc \(Hons\) Computer Science/ })).toHaveLength(2);
    expect(screen.getByText(/Showing 10 programmes/)).toBeInTheDocument();
    expect(screen.getAllByText('Not open for applications.')).toHaveLength(2);
    // The list offers no Apply: the programme page does, once it shows who awards it.
    expect(screen.queryByRole('link', { name: /^Apply/ })).toBeNull();
    expect(screenPrimaryButtons()).toHaveLength(0);

    await userEvent.click(screen.getByRole('button', { name: 'Show more programmes' }));
    const firstNew = await screen.findByRole('link', { name: 'Python for Data Analysis' });
    await waitFor(() => expect(firstNew).toHaveFocus());
    expect(screen.getByText(/Showing 12 programmes/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show more programmes' })).toBeNull();
  });

  it('asks the API for one country when a country is chosen', async () => {
    open('/programmes');
    await screen.findByText(/Showing 10 programmes/);
    // The markets come from the API's filters route, also those on pages not loaded yet (GB is
    // on the second page), and only markets with a programme the list shows (SRS section 30).
    await waitFor(() =>
      expect(
        [...(screen.getByLabelText('Studying from') as HTMLSelectElement).options].map(
          (o) => o.value,
        ),
      ).toEqual(['', 'PK', 'AE', 'GB']),
    );
    await userEvent.selectOptions(screen.getByLabelText('Studying from'), 'AE');
    expect(
      await screen.findByText('Showing 3 programmes for students in United Arab Emirates.'),
    ).toBeInTheDocument();
    for (const meta of document.querySelectorAll('.pp-item-meta'))
      expect(meta.textContent).toMatch(/United Arab Emirates$/);
  });

  it('filters on the server by level, subject, study mode and words, and clears them (task 22b)', async () => {
    const expected = (keep: (e: (typeof catalogEntries)[number]) => boolean) =>
      catalogEntries.filter(keep).length;
    const shows = async (n: number) =>
      expect(
        await screen.findByText(`Showing ${n} programme${n === 1 ? '' : 's'}.`),
      ).toBeInTheDocument();
    open('/programmes');
    await screen.findByText(/Showing 10 programmes/);

    await userEvent.click(await screen.findByRole('checkbox', { name: 'Postgraduate' }));
    await shows(expected((e) => e.program.level === 'pg'));
    for (const meta of document.querySelectorAll('.pp-item-meta'))
      expect(meta.textContent).toMatch(/^Postgraduate/);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Postgraduate' }));

    const subjects = within(screen.getByRole('group', { name: 'Subject' }));
    await userEvent.click(await subjects.findByRole('checkbox', { name: 'Computer Science' }));
    await shows(expected((e) => e.program.subject?.code === 'computing'));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Online and at a centre' }));
    await shows(
      expected((e) => e.program.subject?.code === 'computing' && e.deliveryMode === 'hybrid'),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    await shows(10);
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search programmes' }), 'comp');
    await userEvent.click(screen.getByRole('button', { name: 'Search' }));
    await shows(
      expected((e) => catalogSearchWords(e.program.name).some((w) => w.startsWith('comp'))),
    );
    expect(screen.getByRole('button', { name: 'Clear all' })).toBeInTheDocument();
  });

  it('says what a search may hold and sends nothing the API would refuse (task 22b)', async () => {
    const spy = vi.spyOn(mockApi, 'publicCatalog');
    open('/programmes');
    await screen.findByText(/Showing 10 programmes/);
    const calls = spy.mock.calls.length;
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search programmes' }), 'comp:*');
    await userEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Use letters and numbers only, up to 100 characters.',
    );
    expect(screen.getByRole('searchbox', { name: 'Search programmes' })).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(spy.mock.calls.length).toBe(calls);
    spy.mockRestore();
  });

  it('shows a clear empty state when nothing matches', async () => {
    open('/programmes');
    await screen.findByText(/Showing 10 programmes/);
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search programmes' }), 'zzz');
    await userEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('No programmes match')).toBeInTheDocument();
    expect(screen.getByText(/Try fewer filters or other words/)).toBeInTheDocument();
  });

  it('has no automated accessibility violations, also with filters chosen', async () => {
    const { container } = open('/programmes');
    await screen.findByText(/Showing 10 programmes/);
    expect(await violations(container)).toEqual([]);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Undergraduate' }));
    await screen.findByRole('button', { name: 'Clear all' });
    expect(await violations(container)).toEqual([]);
  });
});

describe('programme page (pages 05 and 06)', () => {
  it('shows the awarding body and recognition notes word for word from the catalog (HEF-03)', async () => {
    const entry = catalogEntries.find((e) => e.id === CATALOG_IDS.bscCs);
    if (!entry?.recognition) throw new Error('fixture');
    const saved = entry.recognition;
    // A text that appears nowhere in the code: the page can only have it from the API.
    entry.recognition = {
      awardingBody: 'Example Awarding Body 7Q',
      recognitionNotes: 'Example note 7Q: recognised for preview purposes only.',
    };
    try {
      open(`/programmes/${CATALOG_IDS.bscCs}`);
      const award = await screen.findByRole('region', { name: 'Who awards it' });
      expect(within(award).getByText('Example Awarding Body 7Q')).toBeInTheDocument();
      expect(
        within(award).getByText('Example note 7Q: recognised for preview purposes only.'),
      ).toBeInTheDocument();
    } finally {
      entry.recognition = saved;
    }
  });

  it('offers one primary action, "Start my application", and no "Ask us" text', async () => {
    open(`/programmes/${CATALOG_IDS.bscCs}`);
    await screen.findByRole('heading', { name: 'BSc (Hons) Computer Science', level: 1 });
    expect(screenPrimaryButtons().map((b) => b.textContent)).toEqual(['Start my application']);
    expect(screen.getByRole('link', { name: 'Start my application' })).toHaveAttribute(
      'href',
      `/apply/${CATALOG_IDS.bscCs}`,
    );
    expect(document.body.textContent).not.toMatch(/Ask us which body/);
    // CMS-ADM-01: the catalogue version and its effective date.
    expect(screen.getByText(/Catalogue version 1, in effect from 1 September 2026/)).toBeVisible();
    expect(
      screen.getByRole('link', { name: 'Ask a question about this programme' }),
    ).toHaveAttribute('href', `/enquire?entry=${CATALOG_IDS.bscCs}`);
  });

  it('says a closed programme is not open, why, and offers no Apply (REG-02)', async () => {
    open(`/programmes/${CATALOG_IDS.certAi}`);
    await screen.findByRole('heading', { name: 'Certificate in Applied AI', level: 1 });
    expect(screen.getByText('This programme is not open for applications.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Start my application' })).toBeNull();
    expect(screenPrimaryButtons()).toHaveLength(0);
    const award = screen.getByRole('region', { name: 'Who awards it' });
    expect(award.textContent).toMatch(/They are not shown now/);
    // No recognition or accreditation wording of the page's own (SRS section 30).
    expect(document.body.textContent).not.toMatch(/accredit|recogni[sz]ed by|awarded by/i);
  });

  it('reads an unknown or malformed address as not found', async () => {
    open('/programmes/not-a-real-entry');
    expect(await screen.findByText('We could not find this.')).toBeInTheDocument();
  });

  it('has no automated accessibility violations, open or closed', async () => {
    for (const id of [CATALOG_IDS.bscCs, CATALOG_IDS.certAi]) {
      const { container, unmount } = open(`/programmes/${id}`);
      await screen.findByRole('region', { name: 'How to apply' });
      expect(await violations(container)).toEqual([]);
      unmount();
    }
  });
});

describe('apply page and the catalog entry', () => {
  it('"Continue my application" returns to the saved draft by its catalog entry', async () => {
    signInAs('student', { personId: 'p-student', permissions: [APPLY_PERMISSION] });
    await mockApi.startDraft(CATALOG_IDS.lapsed, 'k-continue');
    const { unmount } = open('/application-status');
    const links = await screen.findAllByRole('link', { name: 'Continue my application' });
    for (const link of links) expect(link).toHaveAttribute('href', `/apply/${CATALOG_IDS.lapsed}`);
    unmount();
    open(`/apply/${CATALOG_IDS.lapsed}`);
    expect(await screen.findByRole('heading', { name: 'About you', level: 1 })).toBeInTheDocument();
  });

  it('keeps a saved draft open after the catalog closes its entry; the server decides', async () => {
    signInAs('student', { personId: 'p-student', permissions: [APPLY_PERMISSION] });
    await mockApi.startDraft(CATALOG_IDS.certAi, 'k-closed');
    open(`/apply/${CATALOG_IDS.certAi}`);
    expect(await screen.findByRole('heading', { name: 'About you', level: 1 })).toBeInTheDocument();
  });

  it('offers no new form for an entry that is not open, and says why', async () => {
    signInAs('student', { personId: 'p-student', permissions: [APPLY_PERMISSION] });
    open(`/apply/${CATALOG_IDS.certAi}`);
    expect(
      await screen.findByText('Applications for this programme are not open.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save and continue' })).toBeNull();
  });
});

describe('admissions enquiry (task 33 route, task 39 form)', () => {
  it('checks the answers, then sends once and shows a reference', async () => {
    open(`/enquire?entry=${CATALOG_IDS.bscCs}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Send my question' }));
    const summary = await screen.findByRole('group', { name: 'Check these answers' });
    expect(within(summary).getAllByRole('link')).toHaveLength(4);
    expect(screen.getByLabelText('Email')).toHaveAttribute('aria-invalid', 'true');

    await userEvent.type(screen.getByLabelText('Given name'), 'Example');
    await userEvent.type(screen.getByLabelText('Family name'), 'Enquirer');
    await userEvent.type(screen.getByLabelText('Email'), 'enquirer@example.com');
    await userEvent.click(screen.getByLabelText(/IVU admissions may contact me/));
    await userEvent.click(screen.getByRole('button', { name: 'Send my question' }));
    const done = await screen.findByRole('heading', { name: 'We have your question' });
    await waitFor(() => expect(done).toHaveFocus());
    expect(screen.getByText(/^ENQ-/)).toBeInTheDocument();
  });

  it('asks the person to choose a programme first when none is named', async () => {
    open('/enquire');
    expect(await screen.findByRole('link', { name: 'Choose a programme' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send my question' })).toBeNull();
  });

  it('offers no form outside mock mode until the task 33 route exists', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter
          initial={`/enquire?entry=${CATALOG_IDS.bscCs}`}
          routes={[{ pattern: '/enquire', element: <EnquiryPage mocks={false} /> }]}
        />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/online question form opens soon/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send my question' })).toBeNull();
  });

  it('has no automated accessibility violations, also with its errors shown', async () => {
    const { container } = open(`/enquire?entry=${CATALOG_IDS.bscCs}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Send my question' }));
    await screen.findByRole('group', { name: 'Check these answers' });
    expect(await violations(container)).toEqual([]);
  });
});

describe('the live client of the public routes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    configureApiAuth({
      accessToken: async () => undefined,
      onStepUp: () => undefined,
      onSignedOut: () => undefined,
    });
  });

  it('sends no token and only the contract query to /v1/public/catalog', async () => {
    const signedOut = vi.fn();
    configureApiAuth({
      accessToken: async () => 'a-token',
      onStepUp: () => undefined,
      onSignedOut: signedOut,
    });
    const fetchMock = vi.fn(async () => Response.json({ items: [], nextCursor: null }));
    vi.stubGlobal('fetch', fetchMock);
    await liveApi.publicCatalog({ country: 'PK', cursor: 'abc_-1' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/v1\/public\/catalog\?cursor=abc_-1&country=PK$/);
    expect(new Headers(init.headers).has('Authorization')).toBe(false);
    expect(init.credentials).toBe('omit');
    expect(() => liveApi.publicCatalog({ country: 'pk' })).toThrow();
    expect(signedOut).not.toHaveBeenCalled();
  });

  it('sends the filters as comma lists, each checked by the contract (task 22b)', async () => {
    const fetchMock = vi.fn(async () => Response.json({ items: [], nextCursor: null }));
    vi.stubGlobal('fetch', fetchMock);
    await liveApi.publicCatalog({
      levels: ['ug', 'pg', 'ug'],
      subjects: ['computing'],
      modes: ['online', 'hybrid'],
      q: '  data science ',
    });
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    const params = new URL(url, 'http://localhost').searchParams;
    expect(params.get('level')).toBe('ug,pg');
    expect(params.get('subject')).toBe('computing');
    expect(params.get('mode')).toBe('online,hybrid');
    expect(params.get('q')).toBe('data science');
    expect(() => liveApi.publicCatalog({ q: 'a | b' })).toThrow();
    expect(() => liveApi.publicCatalog({ subjects: ['Computing'] })).toThrow();
    expect(() => liveApi.publicCatalog({ levels: ['phd' as 'ug'] })).toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads the markets and subjects from /v1/public/catalog/filters without a token', async () => {
    const fetchMock = vi.fn(async () => Response.json({ countries: [], subjects: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await liveApi.publicCatalogFilters();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/v1\/public\/catalog\/filters$/);
    expect(new Headers(init.headers).has('Authorization')).toBe(false);
  });

  it('never sends a malformed entry id to the API', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(liveApi.publicCatalogEntry('../tenants')).rejects.toMatchObject({ status: 404 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('news, policies and franchise opportunities', () => {
  it('show no invented news or policy text (Decisions 23; task 33 publishes them)', () => {
    render(<NewsPage />);
    expect(screen.getByText('No news yet')).toBeInTheDocument();
    render(<PoliciesPage />);
    expect(screen.getAllByText('Not published yet').length).toBeGreaterThan(0);
  });

  it('shows the country master partner model locked as "Coming later", not hidden', () => {
    render(<FranchisePage />);
    const master = screen.getByRole('heading', { name: /Country master partner/ });
    expect(master.textContent).toMatch(/Coming later/);
    expect(screenPrimaryButtons()).toHaveLength(1);
  });
});
