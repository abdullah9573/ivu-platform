import { readFileSync } from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { AuthProvider } from '@/features/auth/AuthContext';
import type { Me, Membership } from '@/features/auth/identity';
import { homeFor, membershipsFor, navFor } from '@/features/auth/portals';
import { RequireAccess } from '@/features/auth/RequireAccess';
import { resetMockStore } from '@/mocks/server';
import { membership, signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { CentreFinancePage } from './CentreFinancePage';

// The backend role catalog is reference data: reading it keeps these codes true to the roles.
const CATALOG = path.resolve(import.meta.dirname, '../../../../api/refdata/role-catalog.json');
const roles = (
  JSON.parse(readFileSync(CATALOG, 'utf8')) as {
    roles: { code: string; scopeLevel: string; permissions: string[] }[];
  }
).roles;
const codesOf = (role: string) => roles.find((r) => r.code === role)?.permissions ?? [];

const me = (m: Membership): Me => ({
  personId: 'p-test',
  displayName: 'Example',
  memberships: [m],
});

describe('the centre finance officer (live-test fix 2026-12-26)', () => {
  beforeEach(() => resetMockStore());

  it('opens the centre portal on Fees and invoices, the only item of its menu', () => {
    const officer = membership('franchise', codesOf('finance_officer'));
    expect(navFor('franchise', officer.permissions).map((n) => n.label)).toEqual([
      'Fees and invoices',
    ]);
    expect(homeFor(me(officer))).toBe('/franchise/finance');
  });

  it.each([['hq' as const], [null]])(
    'never gives any HQ role of the catalog a centre portal (tenant type %s)',
    (tenantType) => {
      for (const role of roles.filter((r) => r.scopeLevel === 'hq')) {
        const hq = { ...membership('hq', role.permissions), tenantType };
        expect(membershipsFor('franchise', me(hq)), role.code).toEqual([]);
      }
    },
  );

  it('shows Fees and invoices to no other franchise or centre role of the catalog', () => {
    for (const role of ['franchise_admin', 'counsellor', 'centre_manager', 'invigilator']) {
      const labels = navFor('franchise', codesOf(role)).map((n) => n.label);
      expect(labels, role).not.toContain('Fees and invoices');
    }
  });

  it('places a franchise tenant of unknown type in the centre portal by its codes', () => {
    const officer = { ...membership('franchise', codesOf('finance_officer')), tenantType: null };
    expect(membershipsFor('franchise', me(officer))).toHaveLength(1);
  });

  it('CMS-FIN-01: lists the franchise invoices, and says settlements come later', async () => {
    signInAs('franchise', { personId: 'p-franchise', permissions: codesOf('finance_officer') });
    render(
      <AuthProvider>
        <QueryClientProvider client={new QueryClient()}>
          <TestRouter
            initial="/franchise/finance"
            routes={[
              {
                pattern: '/franchise/finance',
                element: (
                  <RequireAccess portal="franchise">
                    <CentreFinancePage />
                  </RequireAccess>
                ),
              },
            ]}
          />
        </QueryClientProvider>
      </AuthProvider>,
    );
    const table = await screen.findByRole('table', { name: 'Invoices' });
    expect(within(table).getByText('EX-INV-0001')).toBeInTheDocument();
    expect(within(table).getByText('Draft (no number yet)')).toBeInTheDocument();
    expect(screen.getByText('Royalty statements and settlements are coming.')).toBeInTheDocument();
  });
});
