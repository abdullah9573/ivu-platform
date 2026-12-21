import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { PublicLayout } from '@/layouts/PublicLayout';
import { SAMPLE_DATA_TITLE } from '@/features/later-phase/laterPhase';
import { screenPrimaryButtons } from '@/test-utils/designRules';
import { TestRouter } from '@/test-utils/test-router';
import { violations } from '@/test-utils/axe';
import { CLASSMATES, HOME_PORTRAIT } from '@/content/home';
import userEvent from '@testing-library/user-event';
import { HomePage } from './HomePage';

function showHome(client = new QueryClient()) {
  return render(
    <AuthProvider>
      <QueryClientProvider client={client}>
        <TestRouter
          initial="/"
          routes={[
            {
              pattern: '/',
              element: (
                <PublicLayout>
                  <HomePage />
                </PublicLayout>
              ),
            },
          ]}
        />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

describe('public home page', () => {
  it('says what IVU is in the title and has one primary button (Design principle 1)', () => {
    showHome();
    expect(
      screen.getByRole('heading', { level: 1, name: 'A university where AI professors teach you' }),
    ).toBeInTheDocument();
    expect(screenPrimaryButtons().map((b) => b.textContent)).toEqual(['Explore programmes']);
    expect(screenPrimaryButtons()[0]).toHaveAttribute('href', '/programmes');
  });

  it('the closing band repeats the one action as a secondary button', () => {
    showHome();
    const closing = within(
      screen.getByRole('region', { name: 'Find the programme that fits you' }),
    );
    const again = closing.getByRole('link', { name: 'Explore programmes' });
    expect(again).toHaveAttribute('href', '/programmes');
    expect(again).not.toHaveClass('ivu-btn-primary');
    expect(closing.getByRole('link', { name: 'Ask a question' })).toHaveAttribute('href', '/help');
  });

  it('"See how it works" leads to the steps, and partners have their own link', () => {
    showHome();
    expect(screen.getByRole('link', { name: 'See how it works' })).toHaveAttribute('href', '#how');
    expect(document.getElementById('how')).toHaveTextContent('How learning works');
    expect(screen.getByRole('link', { name: 'Open an IVU learning centre' })).toHaveAttribute(
      'href',
      '/franchise-opportunities',
    );
  });

  it('shows the whole idea: three parts, three steps, people in charge, two paths', () => {
    showHome();
    const parts = within(screen.getByRole('region', { name: 'One university, three parts' }));
    expect(parts.getAllByRole('listitem').map((li) => li.querySelector('h3')?.textContent)).toEqual(
      ['Learn', 'Study and records', 'Learning centres'],
    );
    const steps = within(screen.getByRole('region', { name: 'How learning works' }));
    expect(steps.getAllByRole('listitem')).toHaveLength(3);
    const charge = within(screen.getByRole('region', { name: 'People stay in charge' }));
    expect(charge.getByText(/People decide high-stakes grades, appeals and awards/)).toBeVisible();
    // AI proposes, people decide (SRS §2, AI-ASSESS-07): the split names who releases results.
    expect(charge.getByRole('heading', { name: 'What the AI does' })).toBeInTheDocument();
    expect(charge.getByRole('heading', { name: 'What IVU academics decide' })).toBeInTheDocument();
    expect(charge.getByText('Moderate marks and approve the release of results')).toBeVisible();
    expect(charge.queryByText(/AI (releases|decides|awards)/i)).toBeNull();
    const paths = within(screen.getByRole('region', { name: 'Choose your path' }));
    expect(paths.getByRole('link', { name: 'Find a programme' })).toHaveAttribute(
      'href',
      '/programmes',
    );
    expect(paths.getByRole('link', { name: 'See how partnership works' })).toHaveAttribute(
      'href',
      '/franchise-opportunities',
    );
  });

  it('photos come from our own site, keep their size, load late and never show the AI professor', () => {
    showHome();
    const photos = [...document.querySelectorAll('main .home-photo img')];
    expect(photos.length).toBe(3);
    for (const img of photos) {
      expect(img.getAttribute('src')).toMatch(/^\/media\/home\/[\w.-]+\.webp$/);
      for (const part of (img.getAttribute('srcset') ?? '').split(',')) {
        expect(part.trim()).toMatch(/^\/media\/home\/[\w.-]+\.webp \d+w$/);
      }
      expect(img).toHaveAttribute('width');
      expect(img).toHaveAttribute('height');
      expect(img).toHaveAttribute('loading', 'lazy');
      expect(img.getAttribute('alt')).not.toMatch(/professor|AI|IVU/);
    }
  });

  it('shows no numbers, ratings or partner logos (none are verified)', () => {
    showHome();
    const text = document.querySelector('main')?.textContent ?? '';
    expect(text).not.toMatch(/\d+[,.]?\d*\s*(\+|%|students|learners|countries|reviews)/i);
    expect(text).not.toMatch(/★|\brated\b|trusted by/i);
  });

  it('shows no video (owner decision 2026-12-21)', () => {
    showHome();
    expect(document.querySelector('video')).toBeNull();
  });

  it('loads no records and shows no sample data (public pages, decision log 2026-12-20)', () => {
    const client = new QueryClient();
    showHome(client);
    // The page itself asks for no records.
    expect(client.getQueryCache().getAll()).toEqual([]);
    expect(screen.queryByText(SAMPLE_DATA_TITLE)).toBeNull();
    expect(document.body.textContent).not.toMatch(/PKR|AED|USD|Apply by/);
  });

  it('makes no claim about accreditation, recognition or the awarding body (HEF-03, M1 Q-14)', () => {
    showHome();
    const text = document.querySelector('main')?.textContent ?? '';
    expect(text).not.toMatch(/accredit|recogni[sz]ed by|ranked|awarded by|awards your degree/i);
    expect(text).not.toMatch(/each programme page shows/i);
    expect(text).toMatch(/Ask us which body awards a programme/);
    // Availability is never promised everywhere: enrolment needs an approved country (REG-01/02).
    expect(text).not.toMatch(/worldwide|anywhere in the world|every country/i);
    expect(text).toMatch(/open in approved countries/);
  });

  it('shows the AI professor and classmates as AI-generated likenesses, never as photos of people', () => {
    expect(HOME_PORTRAIT.src).toMatch(/^\/media\/home\/ai-[\w.-]+$/);
    expect(HOME_PORTRAIT.alt).toMatch(/AI-generated/);
    for (const c of CLASSMATES) {
      expect(c.src).toMatch(/^\/media\/home\/ai-[\w.-]+$/);
      expect(c.alt).toMatch(/AI-generated/);
    }
    // The real photos of people studying never borrow the AI file names.
    showHome();
    for (const img of document.querySelectorAll('main .home-photo img')) {
      expect(img.getAttribute('src')).not.toMatch(/\/ai-/);
    }
  });

  it('folds the header links into a Menu button that opens and closes with Escape', async () => {
    showHome();
    const user = userEvent.setup();
    const button = screen.getByRole('button', { name: 'Menu' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(
      within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', {
        name: 'Programmes',
      }),
    ).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).toHaveFocus();
  });

  it('has no automated accessibility violations', async () => {
    const { container } = showHome();
    expect(await violations(container)).toEqual([]);
  });
});
