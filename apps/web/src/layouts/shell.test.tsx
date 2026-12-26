import fs from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { HQ_OPERATIONS, permissionsFor, type PortalId } from '@/features/auth/permissions';
import {
  activeMenuFor,
  homeFor,
  PHONE_BAR_ITEMS,
  phoneBarFor,
  PORTALS,
  sideMenuOf,
} from '@/features/auth/portals';
import { violations } from '@/test-utils/axe';
import { signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { AppShell } from './AppShell';
import { FocusLayout } from './FocusLayout';

const src = path.resolve(import.meta.dirname, '..');
const css = (p: string) => fs.readFileSync(path.join(src, p), 'utf8');

const Page = () => <h1>Page content</h1>;

const PERMISSIONS_HQ_ALL = [...permissionsFor('hq'), ...HQ_OPERATIONS];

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

describe('app shell: side menu (screen designs, owner decision 2026-12-22, menus)', () => {
  it('builds the menu from the permissions held, never from a role name', async () => {
    shell('staff', '/staff', ['assessment.moderation.resolve', 'sis.record.manage']);
    await screen.findByRole('heading', { name: 'Page content' });
    // The teacher menu holds the staff home; the office menu is one link away.
    expect(linkNames(sideMenu())).toEqual(['Home', 'Reviews to do', 'Help and support']);
    expect(within(sideMenu()).getByText('Teacher portal')).toBeInTheDocument();
    expect(within(sideMenu()).getByRole('link', { name: 'Staff portal' })).toHaveAttribute(
      'href',
      '/staff/records',
    );
  });

  it.each([
    [
      'student',
      'Student portal',
      [
        'Home',
        'Timetable',
        'My courses',
        'Assignments',
        'Grades',
        'Fees and payments',
        'Help and requests',
      ],
    ],
    [
      'franchise',
      'Centre portal',
      [
        'Dashboard',
        'Leads and students',
        'Centre and rooms',
        'Staff',
        'Support cases',
        'Exam sessions',
        'Compliance',
        // The second section: not in the 07 menu design (live-test fix 2026-12-26).
        'Fees and invoices',
      ],
    ],
  ] as const)('%s: the menu of the screen designs, in their order', async (portal, name, items) => {
    shell(portal, PORTALS[portal].base);
    await screen.findByRole('heading', { name: 'Page content' });
    expect(within(sideMenu()).getByText(name)).toBeInTheDocument();
    expect(linkNames(sideMenu())).toEqual(items);
  });

  it('hq: the HQ console items first, then the operations areas in their own section', async () => {
    shell('hq', '/hq', [...PERMISSIONS_HQ_ALL, 'cms.content.publish', 'audit.event.read']);
    await screen.findByRole('heading', { name: 'Page content' });
    expect(
      within(sideMenu()).getByText('HQ console', { selector: '.app-portal' }),
    ).toBeInTheDocument();
    const names = linkNames(sideMenu());
    expect(names.slice(0, 7)).toEqual([
      'Network',
      'Territories',
      'Franchises',
      'Country launches',
      'Royalties',
      'Brand and claims',
      'Security',
    ]);
    expect(within(sideMenu()).getByText('Operations')).toBeInTheDocument();
    expect(names.slice(7)).toEqual([
      'Contracts',
      'People and access',
      'Admissions',
      'Programmes and intakes',
      'Finance',
    ]);
  });

  it('each menu keeps seven items at most, the HQ console eight (owner decision 2026-12-22)', () => {
    for (const portal of Object.keys(PORTALS) as PortalId[]) {
      const p = PORTALS[portal];
      const side = sideMenuOf(p.nav);
      const lists = p.groups
        ? p.groups.map((g) => side.filter((n) => n.groups?.includes(g.id)))
        : [side.filter((n) => !n.section), side.filter((n) => n.section)];
      for (const list of lists) {
        expect(list.length).toBeLessThanOrEqual(
          portal === 'hq' && list[0]?.href === p.base ? 8 : 7,
        );
      }
      for (const n of p.nav) expect(n.label.trim()).not.toBe('');
    }
  });

  it('staff: shows the registry menu for registry work, with its own name', async () => {
    shell('staff', '/staff/release', ['assessment.grade.release', 'assessment.moderation.resolve']);
    await screen.findByRole('heading', { name: 'Page content' });
    expect(within(sideMenu()).getByText('Registry and exam board')).toBeInTheDocument();
    expect(linkNames(sideMenu())).toEqual(['Results release', 'Help and support']);
    expect(within(sideMenu()).getByRole('link', { name: 'Results release' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(
      within(crumbs)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Registry', 'Results release']);
    expect(within(sideMenu()).getByRole('link', { name: 'Teacher portal' })).toHaveAttribute(
      'href',
      '/staff/moderation',
    );
  });

  it('lands each person on a page that is in their own side menu', () => {
    const registrar = signInAs('staff', {
      permissions: ['assessment.grade.release', 'sis.record.manage'],
    });
    expect(homeFor(registrar)).toBe('/staff/release');
    expect(homeFor(signInAs('staff', { permissions: ['finance.refund.request'] }))).toBe(
      '/staff/finance',
    );
    expect(homeFor(signInAs('staff'))).toBe('/staff');
  });

  it('marks the current page and puts the person and Sign out at the foot', async () => {
    shell('staff', '/staff/records');
    await screen.findByRole('heading', { name: 'Page content' });
    expect(within(sideMenu()).getByRole('link', { name: 'Student records' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    const signOut = within(sideMenu()).getByRole('button', { name: 'Sign out' });
    expect(signOut).toHaveClass('app-signout');
    expect(signOut.closest('.app-user')).toHaveTextContent('Example Person');
  });

  it('a page under a menu item keeps that item current (a request under Help and requests)', async () => {
    shell('student', '/app/help/tickets/t-1');
    await screen.findByRole('heading', { name: 'Page content' });
    expect(within(sideMenu()).getByRole('link', { name: 'Help and requests' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('shows a count only where a data source answers, and says what it counts', async () => {
    shell('staff', '/staff');
    await screen.findByRole('heading', { name: 'Page content' });
    // Mock mode: the appeals count reads the staff summary, as the staff home does.
    expect(
      await within(sideMenu()).findByRole('link', { name: /^Appeals, \d+ open$/ }),
    ).toBeInTheDocument();
    // Help and support has no data source, so it never shows a number.
    expect(within(sideMenu()).getByRole('link', { name: 'Help and support' })).toBeInTheDocument();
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
    ['student', '/app', 'Home', 'Search courses, lessons or help'],
    ['staff', '/staff', 'Home', 'Search students or courses'],
    ['franchise', '/franchise', 'Example Tenant', 'Search leads or students'],
    ['hq', '/hq', 'HQ console', 'Search centres, agents or countries'],
  ] as const)(
    '%s: the person context, search, Text size, Help and the bell, all in the current portal',
    async (p, base, context, search) => {
      shell(p, base);
      await screen.findByRole('heading', { name: 'Page content' });
      expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent(context);
      // The phone bar may hold a Help item too; both stay in the current portal.
      for (const help of screen.getAllByRole('link', { name: 'Help' })) {
        expect(help).toHaveAttribute('href', `${base}/help`);
      }
      expect(screen.getByRole('link', { name: /^Notifications/ })).toHaveAttribute(
        'href',
        `${base}/notifications`,
      );
      expect(screen.getByRole('link', { name: 'Search' })).toHaveAttribute(
        'href',
        `${base}/search`,
      );
      expect(screen.getByRole('searchbox', { name: search })).toBeInTheDocument();
      // One Text size button; the three sizes open from it.
      expect(screen.queryByRole('radiogroup', { name: 'Text size' })).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Text size' }));
      expect(screen.getByRole('radiogroup', { name: 'Text size' })).toBeInTheDocument();
    },
  );
});

describe('app shell: phone bottom bar (Design README, Layout; 08-phone-screens)', () => {
  it.each([
    ['student', ['Home', 'Courses', 'Tutor', 'Tasks']],
    ['staff', ['Home', 'Reviews', 'Appeals', 'Help']],
    ['franchise', ['Dashboard', 'Leads and students', 'Centre and rooms', 'Staff']],
    ['hq', ['Network', 'Franchises', 'People and access', 'Finance']],
  ] as const)('%s: five places, four menu items and More', async (portal, items) => {
    shell(portal, PORTALS[portal].base);
    await screen.findByRole('heading', { name: 'Page content' });
    const bar = phoneBar();
    const places = bar.querySelectorAll(':scope > .ivu-nav');
    expect(places).toHaveLength(5);
    expect(within(bar).getAllByRole('link')).toHaveLength(PHONE_BAR_ITEMS);
    expect(within(bar).getByRole('button', { name: 'More' })).toBeInTheDocument();
    expect(linkNames(bar)).toEqual(items);
  });

  it('the tutor is a phone tab only, never in the side menu (08-phone-screens page 01)', async () => {
    shell('student', '/app');
    await screen.findByRole('heading', { name: 'Page content' });
    expect(within(phoneBar()).getByRole('link', { name: 'Tutor' })).toHaveAttribute(
      'href',
      '/app/tutor',
    );
    expect(within(sideMenu()).queryByRole('link', { name: /tutor/i })).toBeNull();
  });

  it('More opens the rest of the menu and Sign out', async () => {
    shell('hq', '/hq');
    await screen.findByRole('heading', { name: 'Page content' });
    await userEvent.click(within(phoneBar()).getByRole('button', { name: 'More' }));
    const sheet = await screen.findByRole('dialog', { name: 'More' });
    expect(linkNames(sheet)).toEqual([
      'Territories',
      'Country launches',
      'Royalties',
      'Contracts',
      'Admissions',
      'Programmes and intakes',
    ]);
    expect(within(sheet).getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('never shows an item the permissions do not open, and fills the bar from the rest', () => {
    const granted = [
      'assessment.moderation.resolve',
      'sis.record.manage',
      'assessment.appeal.decide',
    ];
    const { bar, more } = phoneBarFor(activeMenuFor('staff', granted, '/staff').menu);
    expect(bar.map((n) => n.label)).toEqual([
      'Home',
      'Reviews to do',
      'Appeals',
      'Help and support',
    ]);
    expect(more).toEqual([]);
    const menu = activeMenuFor('staff', permissionsFor('staff'), '/staff/records').menu;
    const all = phoneBarFor(menu);
    expect(all.bar).toHaveLength(PHONE_BAR_ITEMS);
    expect([...all.bar, ...all.more]).toHaveLength(menu.length);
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
