import fs from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { permissionsFor, type PortalId } from '@/features/auth/permissions';
import { navFor, PHONE_BAR_ITEMS, phoneBarFor, PORTALS } from '@/features/auth/portals';
import { violations } from '@/test-utils/axe';
import { signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { AppShell } from './AppShell';
import { FocusLayout } from './FocusLayout';

const src = path.resolve(import.meta.dirname, '..');
const css = (p: string) => fs.readFileSync(path.join(src, p), 'utf8');

const Page = () => <h1>Page content</h1>;

function show(at: string, element: ReactNode) {
  return render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={at} routes={[{ pattern: at, element }]} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

function shell(portal: PortalId, at: string, permissions?: string[]) {
  signInAs(portal, permissions ? { permissions } : {});
  return show(
    at,
    <AppShell>
      <Page />
    </AppShell>,
  );
}

const sideMenu = () => screen.getByRole('navigation', { name: 'Main' });
const phoneBar = () => screen.getByRole('navigation', { name: 'Main menu' });
const linkNames = (el: HTMLElement) =>
  within(el)
    .getAllByRole('link')
    .filter((a) => a.classList.contains('ivu-nav'))
    .map((a) => a.textContent);

afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

describe('app shell: side menu (Design README, Layout and principle 4)', () => {
  it('builds the menu from the permissions held, never from a role name', async () => {
    shell('staff', '/staff', ['assessment.moderation.resolve', 'sis.record.manage']);
    await screen.findByRole('heading', { name: 'Page content' });
    expect(linkNames(sideMenu())).toEqual(['Home', 'Grade moderation', 'Student records']);
  });

  it.each(Object.keys(PORTALS) as PortalId[])(
    '%s: at most seven menu items, each with a written label',
    async (portal) => {
      expect(PORTALS[portal].nav.length).toBeLessThanOrEqual(7);
      shell(portal, PORTALS[portal].base);
      await screen.findByRole('heading', { name: 'Page content' });
      const items = linkNames(sideMenu());
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThanOrEqual(7);
      for (const label of items) expect(label?.trim()).not.toBe('');
    },
  );

  it('marks the current page and keeps Sign out as a real button', async () => {
    shell('staff', '/staff/records');
    await screen.findByRole('heading', { name: 'Page content' });
    expect(within(sideMenu()).getByRole('link', { name: 'Student records' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(sideMenu()).getByRole('button', { name: 'Sign out' })).toHaveClass('ivu-nav');
  });

  it('fits the 220px menu items inside the 248px side menu (14px each side)', () => {
    const shellCss = css('design-system/shell.css');
    expect(shellCss).toMatch(/\.app-sidebar \{[^}]*padding: var\(--space-6\) 14px;/);
    expect(css('design-system/components.css')).toMatch(/\.ivu-nav \{[^}]*width: 220px;/);
    expect(css('styles/tokens.css')).toContain('--sidebar-width: 248px;');
  });

  it('uses 48px page padding and 40px between groups', () => {
    const page = /\.app-page \{([^}]*)\}/.exec(css('design-system/shell.css'))?.[1] ?? '';
    expect(page).toContain('padding-top: var(--space-12);');
    expect(page).toContain('gap: var(--space-10);');
    expect(css('styles/tokens.css')).toContain('--space-10: 40px;');
  });
});

describe('app shell: top bar', () => {
  it.each([
    ['student', '/app'],
    ['staff', '/staff'],
    ['franchise', '/franchise'],
    ['hq', '/hq'],
  ] as const)('%s: Help, Notifications and Search stay in the current portal', async (p, base) => {
    shell(p, base);
    await screen.findByRole('heading', { name: 'Page content' });
    expect(screen.getByRole('link', { name: 'Help' })).toHaveAttribute('href', `${base}/help`);
    expect(screen.getByRole('link', { name: /^Notifications/ })).toHaveAttribute(
      'href',
      `${base}/notifications`,
    );
    expect(screen.getByRole('link', { name: 'Search' })).toHaveAttribute('href', `${base}/search`);
    expect(screen.getByRole('searchbox', { name: 'Search courses and help' })).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Text size' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeInTheDocument();
  });
});

describe('app shell: phone bottom bar (Design README, Layout)', () => {
  it.each(Object.keys(PORTALS) as PortalId[])(
    '%s: five places, four menu items and More',
    async (portal) => {
      shell(portal, PORTALS[portal].base);
      await screen.findByRole('heading', { name: 'Page content' });
      const bar = phoneBar();
      const places = bar.querySelectorAll(':scope > .ivu-nav');
      expect(places).toHaveLength(5);
      expect(within(bar).getAllByRole('link')).toHaveLength(PHONE_BAR_ITEMS);
      expect(within(bar).getByRole('button', { name: 'More' })).toBeInTheDocument();
      // The four chosen for the phone are the ones marked in the portal's menu.
      const marked = PORTALS[portal].nav.filter((n) => n.phone).map((n) => n.label);
      expect(linkNames(bar)).toEqual(marked);
    },
  );

  it('More opens the rest of the menu and Sign out', async () => {
    shell('staff', '/staff');
    await screen.findByRole('heading', { name: 'Page content' });
    await userEvent.click(within(phoneBar()).getByRole('button', { name: 'More' }));
    const sheet = await screen.findByRole('dialog', { name: 'More' });
    expect(linkNames(sheet)).toEqual(['Appeals', 'Finance', 'Support desk']);
    expect(within(sheet).getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('never shows an item the permissions do not open, and fills the bar from the rest', () => {
    const granted = [
      'assessment.moderation.resolve',
      'sis.record.manage',
      'assessment.appeal.decide',
    ];
    const { bar, more } = phoneBarFor(navFor('staff', granted));
    expect(bar.map((n) => n.label)).toEqual([
      'Home',
      'Grade moderation',
      'Student records',
      'Appeals',
    ]);
    expect(more).toEqual([]);
    const all = phoneBarFor(navFor('staff', permissionsFor('staff')));
    expect(all.bar).toHaveLength(PHONE_BAR_ITEMS);
    expect([...all.bar, ...all.more]).toHaveLength(navFor('staff', permissionsFor('staff')).length);
  });

  it('labels are 14px at least and buttons stretch on phones', () => {
    const shellCss = css('design-system/shell.css');
    expect(shellCss).toMatch(/\.app-tabbar \.ivu-nav \{[^}]*font-size: 0\.875rem;/);
    expect(shellCss).toMatch(/\.app-page \.ivu-btn,\s*\.focus-main \.ivu-btn \{\s*width: 100%;/);
    expect(shellCss).toMatch(/\.ivu-table-wrap \{\s*overflow-x: auto;/);
  });
});

describe('focus mode: live class and exam room', () => {
  it('hides the side menu and the bottom bar and keeps the Text size control', async () => {
    signInAs('student');
    show(
      '/exam/e1',
      <FocusLayout>
        <Page />
      </FocusLayout>,
    );
    await screen.findByRole('heading', { name: 'Page content' });
    expect(screen.queryByRole('navigation', { name: 'Main' })).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Main menu' })).not.toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Text size' })).toBeInTheDocument();
    // The name is not a link, so nobody leaves by accident; the page gives the way out.
    expect(screen.queryByRole('link', { name: 'Imperial Virtual University' })).toBeNull();
  });
});

describe('shell accessibility (WCAG 2.2 AA, automated part)', () => {
  it('the app shell has no automated violations', async () => {
    const { container } = shell('staff', '/staff');
    await screen.findByRole('heading', { name: 'Page content' });
    expect(await violations(container)).toEqual([]);
  });

  it('the More sheet has no automated violations', async () => {
    shell('franchise', '/franchise');
    await screen.findByRole('heading', { name: 'Page content' });
    await userEvent.click(within(phoneBar()).getByRole('button', { name: 'More' }));
    await screen.findByRole('dialog', { name: 'More' });
    expect(await violations(document.body)).toEqual([]);
  });

  it('the focus layout has no automated violations', async () => {
    signInAs('student');
    const { container } = show(
      '/exam/e1',
      <FocusLayout>
        <Page />
      </FocusLayout>,
    );
    await screen.findByRole('heading', { name: 'Page content' });
    expect(await violations(container)).toEqual([]);
  });
});
