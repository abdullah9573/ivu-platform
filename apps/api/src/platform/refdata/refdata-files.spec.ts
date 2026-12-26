import { cp, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  approvedDataHash,
  assertFixturesAllowed,
  canonicalJson,
  loadRefdata,
  readRefdataFiles,
  REFDATA_FIXTURES_DIR,
  RefdataFileError,
  RefdataFixturesRefusedError,
  validateRefdata,
} from './refdata-files.js';
import { refdataRows } from './refdata-rows.js';
import type { RefdataFileName } from './refdata-schemas.js';
import {
  connectionUrlProblem,
  fixturesTargetProblem,
  isLocalDatabaseUrl,
  refdataTargetProblem,
} from './refdata-target.js';

// The reviewed reference-data files (Milestone 1 task 1; owner decisions
// 2026-12-19 on Q-13 and on sensitive reference data; fix round 1). These
// run in the existing unit-test step, so a file that breaks its schema, or
// a change to a sensitive row without an approver record, fails CI without
// a new job.

type Json = Record<string, unknown>;
type Files = Record<RefdataFileName, Json>;

/** Deep copies of the committed production and fixture files, to change in one test. */
async function committed(): Promise<{ prod: Files; fix: Files }> {
  return {
    prod: structuredClone((await readRefdataFiles()) as Files),
    fix: structuredClone((await readRefdataFiles(REFDATA_FIXTURES_DIR)) as Files),
  };
}

function problemsOf(prod: Files, fix?: Files): readonly string[] {
  try {
    validateRefdata(prod, fix);
  } catch (error) {
    if (error instanceof RefdataFileError) return error.problems;
    throw error;
  }
  return [];
}

/** Adds an approver record that covers the file's current data. */
function approve(file: Json, id: string, approver: 'owner' | 'test_fixture' = 'owner'): void {
  (file['approvals'] as Json[]).push({
    id,
    summary: 'Example change for a test',
    preparedBy: 'lead_agent',
    approver,
    pullRequest: 1,
    dataSha256: approvedDataHash(file),
  });
}

function roleNamed(files: Files, code: string): Json {
  return (files['role-catalog.json']['roles'] as Json[]).find((role) => role['code'] === code)!;
}

describe('reference-data files (task 1, Q-13)', () => {
  it('accepts the committed files, each sensitive file covered by its last approver record', async () => {
    const loaded = await loadRefdata({ fixtures: { nodeEnv: 'test' } });

    expect(loaded.approvals.map((status) => [status.file, status.covered])).toEqual([
      ['role-catalog.json', true],
      ['curriculum.json', true],
      ['compliance.json', true],
      ['fixtures/role-catalog.json', true],
      ['fixtures/curriculum.json', true],
      ['fixtures/compliance.json', true],
    ]);
    expect(loaded.includesFixtures).toBe(true);
    expect(loaded.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps every fake row out of the production files (fix round 1, D2; Q-14)', async () => {
    const { set } = await loadRefdata();
    const text = canonicalJson(set);

    expect(set.ref.countries).toEqual([]);
    expect(set.ref.currencies).toEqual([]);
    expect(set.compliance.countryPolicies).toEqual([]);
    expect(set.compliance.programAuthorizations).toEqual([]);
    expect(set.financeTax.taxCodes).toEqual([]);
    expect(set.territories.territories).toEqual([]);
    expect(text).not.toMatch(/"XA|"XTS|"EX-|"EX1/);
  });

  it('keeps the placeholder applicant notice a fixture, marked as not legal text (owner decision 2026-12-20, d)', async () => {
    const production = await loadRefdata();
    const withFixtures = await loadRefdata({ fixtures: { nodeEnv: 'test' } });

    expect(production.set.privacy.notices).toEqual([]);
    const versions = withFixtures.set.privacy.notices.flatMap((notice) => notice.versions);
    expect(versions.length).toBeGreaterThan(0);
    for (const notice of withFixtures.set.privacy.notices) {
      expect(notice.title).toContain('placeholder, not legal text');
    }
    for (const version of versions) {
      const text = await readFile(
        join(REFDATA_FIXTURES_DIR, 'files', `${version.fileId}.txt`),
        'utf8',
      );
      expect(text).toContain('PLACEHOLDER, NOT LEGAL TEXT');
    }
  });

  it('uses only ISO user-assigned codes for the fake countries and approves none (Q-14)', async () => {
    const { set } = await loadRefdata({ fixtures: { nodeEnv: 'test' } });

    // ISO 3166-1 reserves AA, QM to QZ, XA to XZ and ZZ for user assignment.
    const userAssigned = /^(?:AA|Q[M-Z]|X[A-Z]|ZZ)$/;
    expect(set.ref.countries.every((country) => userAssigned.test(country.code))).toBe(true);
    expect(
      set.compliance.countryPolicies.filter((policy) => policy.launchStatus === 'approved'),
    ).toEqual([]);
  });

  it.each(['production', 'staging', ''])(
    'refuses the fixture rows when the environment is %j (fix round 1, D2)',
    async (nodeEnv) => {
      expect(() => assertFixturesAllowed(nodeEnv)).toThrow(RefdataFixturesRefusedError);
      await expect(loadRefdata({ fixtures: { nodeEnv } })).rejects.toBeInstanceOf(
        RefdataFixturesRefusedError,
      );
    },
  );

  it('accepts the fixture rows in development and test', () => {
    expect(() => assertFixturesAllowed('development')).not.toThrow();
    expect(() => assertFixturesAllowed('test')).not.toThrow();
  });

  it('marks fixture rows as fixtures, never as owner-approved', async () => {
    const { prod, fix } = await committed();
    (fix['compliance.json']['approvals'] as Json[])[0]!['approver'] = 'owner';
    (prod['compliance.json']['approvals'] as Json[])[0]!['approver'] = 'test_fixture';

    const problems = problemsOf(prod, fix);
    expect(problems).toContainEqual(expect.stringContaining('must name the approver test_fixture'));
    expect(problems).toContainEqual(expect.stringContaining('must name the approver owner'));
    const rows = refdataRows((await loadRefdata({ fixtures: { nodeEnv: 'test' } })).set);
    expect(rows.get('curriculum.program_versions')![0]).toMatchObject({
      approved_by: 'test_fixture',
      approval_ref: 'fixture',
    });
  });

  it('holds the Milestone 1 roles as the owner decided (Decisions 9 and 12, owner decisions 2026-12-20)', async () => {
    const { set } = await loadRefdata();
    const role = (code: string) => set.roleCatalog.roles.find((entry) => entry.code === code)!;
    const conflictsOf = (code: string) =>
      set.roleCatalog.conflicts
        .filter((conflict) => conflict.roles.includes(code))
        .map((conflict) => conflict.roles.find((other) => other !== code))
        .sort();

    expect(role('franchise_director')).toMatchObject({
      scopeLevel: 'hq',
      isPrivileged: true,
      requiresMfa: true,
      requiresApproval: true,
      grantNeedsSecondApprover: true,
      allowsGlobalScope: false,
    });
    // Decision 12 and the owner decisions of 2026-12-20 (a); task 65 adds
    // hq_finance_approver, like finance_approver (director_and_money).
    expect(conflictsOf('franchise_director')).toEqual(
      [
        'due_diligence_reviewer',
        'finance_approver',
        'franchise_admin',
        'hq_finance_approver',
        'hq_network_admin',
        'security_auditor',
        // Milestone 2 task 12: the settlement approver and the payout officer,
        // like the other money approvers.
        'settlement_approver',
        'payout_officer',
      ].sort(),
    );
    expect(conflictsOf('cms_editor')).toEqual(['cms_publisher']);
    expect(conflictsOf('admissions_officer')).toEqual(['counsellor']);
    // Owner decision 2026-12-20 (c).
    for (const code of ['hq_staff_admin', 'registrar']) {
      expect(role(code).permissions).toContain('core.role_grant.manage');
    }
    for (const code of ['due_diligence_reviewer', 'admissions_officer']) {
      expect(role(code)).toMatchObject({ scopeLevel: 'hq', isPrivileged: false });
    }
    for (const code of ['cms_editor', 'cms_publisher']) {
      expect(role(code)).toMatchObject({ scopeLevel: 'hq', requiresMfa: true });
    }
    // HQ privileged roles have no grantor: the bootstrap runbook sets up their holders (DM-5).
    expect(
      set.roleCatalog.roles.filter((entry) => entry.grants.includes('franchise_director')),
    ).toEqual([]);
  });

  it('keeps issuing and approving money apart in the HQ finance roles (M1-18, D16)', async () => {
    const { set } = await loadRefdata();
    const role = (code: string) => set.roleCatalog.roles.find((entry) => entry.code === code)!;
    const conflictsOf = (code: string) =>
      set.roleCatalog.conflicts
        .filter((conflict) => conflict.roles.includes(code))
        .map((conflict) => conflict.roles.find((other) => other !== code))
        .sort();
    const approvals = [
      'finance.fee.approve',
      'finance.award.approve',
      'finance.credit_note.approve',
    ];
    // The officer holds no approval code; the approver issues nothing.
    for (const code of approvals) {
      expect(role('hq_finance_officer').permissions).not.toContain(code);
      expect(role('hq_finance_approver').permissions).toContain(code);
    }
    expect(role('hq_finance_approver').permissions).not.toContain('finance.invoice.issue');
    // Only HQ approves fee versions, so local tuition always needs HQ (DM-2).
    expect(
      set.roleCatalog.roles
        .filter((entry) => entry.permissions.includes('finance.fee.approve'))
        .map((entry) => entry.code),
    ).toEqual(['hq_finance_approver']);
    // Whoever issues money never approves it, at either level (the roles,
    // their flags and full conflict lists are task 65's).
    expect(conflictsOf('hq_finance_officer')).toEqual(
      expect.arrayContaining(['finance_approver', 'hq_finance_approver']),
    );
    expect(conflictsOf('finance_officer')).toEqual(
      expect.arrayContaining(['finance_approver', 'hq_finance_approver']),
    );
    const holders = (code: string) =>
      set.roleCatalog.roles
        .filter((entry) => entry.permissions.includes(code))
        .map((entry) => entry.code)
        .sort();
    expect(holders('finance.award.approve')).toEqual(['finance_approver', 'hq_finance_approver']);
    expect(holders('finance.credit_note.approve')).toEqual([
      'finance_approver',
      'hq_finance_approver',
    ]);
    expect(holders('finance.fee.manage')).toEqual(['finance_officer', 'hq_finance_officer']);
    // Option A (owner decision on PR #62, DM-2): both HQ finance roles reach
    // the franchise books below HQ, and only with finance codes, so their
    // reach below HQ is finance only. The one exception is the approver's
    // check of a franchise's teach-out funding evidence (owner decision
    // 2026-12-23 "A", Decisions 37), a financial check made on the franchise.
    const nonFinance: Record<string, string[]> = {
      hq_finance_officer: [],
      hq_finance_approver: ['franchise.funding.check'],
    };
    for (const [code, allowed] of Object.entries(nonFinance)) {
      expect(role(code)).toMatchObject({ scopeLevel: 'hq', inheritsDown: true, requiresMfa: true });
      expect(
        role(code).permissions.filter((permission) => !permission.startsWith('finance.')),
      ).toEqual(allowed);
    }
    // Franchise finance roles stay in their own franchise.
    for (const code of ['finance_officer', 'finance_approver']) {
      expect(role(code)).toMatchObject({ scopeLevel: 'franchise', inheritsDown: false });
    }
    // The privileged approver has no grantor (bootstrap runbook, DM-5).
    expect(
      set.roleCatalog.roles.filter((entry) => entry.grants.includes('hq_finance_approver')),
    ).toEqual([]);
  });

  it('fails a file that breaks its schema', async () => {
    const { prod } = await committed();
    roleNamed(prod, 'counsellor')['scopeLevel'] = 'galaxy';

    expect(problemsOf(prod).join('\n')).toContain('role-catalog.json: roles.');
  });

  it('fails an unknown field, so a typo never passes silently', async () => {
    const { prod } = await committed();
    (prod['ref.json']['languages'] as Json[])[0]!['dir'] = 'ltr';

    expect(problemsOf(prod).join('\n')).toContain('ref.json: languages.0');
  });

  it.each([
    [
      'a permission added to a role',
      (files: Files) => {
        (roleNamed(files, 'counsellor')['permissions'] as string[]).push('core.tenant.read');
      },
      'role-catalog.json',
    ],
    [
      'a grantability row',
      (files: Files) => {
        (roleNamed(files, 'franchise_admin')['grants'] as string[]).push('franchise_admin');
      },
      'role-catalog.json',
    ],
    [
      'a removability row',
      (files: Files) => {
        (roleNamed(files, 'hq_staff_admin')['removes'] as string[]).pop();
      },
      'role-catalog.json',
    ],
    [
      'a conflict row',
      (files: Files) => {
        (files['role-catalog.json']['conflicts'] as Json[]).pop();
      },
      'role-catalog.json',
    ],
    [
      'a role flag',
      (files: Files) => {
        roleNamed(files, 'franchise_director')['grantNeedsSecondApprover'] = false;
      },
      'role-catalog.json',
    ],
    [
      'a credit type',
      (files: Files) => {
        (files['curriculum.json']['creditTypes'] as Json[])[0]!['label'] = 'Changed label';
      },
      'curriculum.json',
    ],
    [
      'a country policy added',
      (files: Files) => {
        files['compliance.json']['countryPolicies'] = [
          {
            id: '019b2a02-0000-7000-8000-000000000999',
            countryCode: 'XA',
            versionNo: 1,
            launchStatus: 'blocked',
            residencyRule: 'none',
            aiRules: {},
            guardianConsentAge: null,
            effectiveFrom: '2027-01-01',
            approval: 'm1-1-pilot-reference-data',
            legalReview: [],
            signoffs: [],
          },
        ];
      },
      'compliance.json',
    ],
  ])(
    'fails %s changed without an approver record (owner decision 2026-12-19)',
    async (_label, change, file) => {
      const { prod, fix } = await committed();
      change(prod);

      const problems = problemsOf(prod, fix);
      expect(problems).toContainEqual(
        expect.stringContaining(`${file}: the data changed without a new approver record`),
      );

      // The same change with a new owner approver record passes that check.
      approve(prod[file as RefdataFileName], 'example-change');
      expect(problemsOf(prod, fix)).not.toContainEqual(
        expect.stringContaining('the data changed without a new approver record'),
      );
    },
  );

  it.each([
    [
      'a country policy',
      (files: Files) => {
        (files['compliance.json']['countryPolicies'] as Json[])[0]!['residencyRule'] = 'in_region';
      },
      'compliance.json',
    ],
    [
      'a program authorization',
      (files: Files) => {
        (files['compliance.json']['programAuthorizations'] as Json[])[0]!['deliveryMode'] =
          'hybrid';
      },
      'compliance.json',
    ],
    [
      'a curriculum row',
      (files: Files) => {
        const program = (files['curriculum.json']['programs'] as Json[])[0]!;
        (program['versions'] as Json[])[0]!['durationMonths'] = 7;
      },
      'curriculum.json',
    ],
  ])('fails %s in a fixture file changed without a record', async (_label, change, file) => {
    const { prod, fix } = await committed();
    change(fix);

    expect(problemsOf(prod, fix)).toContainEqual(
      expect.stringContaining(`fixtures/${file}: the data changed without a new approver record`),
    );
    approve(fix[file as RefdataFileName], 'example-change', 'test_fixture');
    expect(problemsOf(prod, fix)).toEqual([]);
  });

  it('accepts an approver record only from the owner', async () => {
    const { prod } = await committed();
    const records = prod['compliance.json']['approvals'] as Json[];
    records.at(-1)!['approver'] = 'lead_agent';

    expect(problemsOf(prod).join('\n')).toContain('compliance.json: approvals.0.approver');
  });

  it('fails a versioned row that names an approval its file does not have', async () => {
    const { prod, fix } = await committed();
    const policy = (fix['compliance.json']['countryPolicies'] as Json[])[0]!;
    policy['approval'] = 'no-such-change';
    approve(fix['compliance.json'], 'example-change', 'test_fixture');

    expect(problemsOf(prod, fix)).toContainEqual(
      expect.stringContaining('names unknown approval no-such-change'),
    );
  });

  it('fails a program that names an unknown subject (task 22b)', async () => {
    const { prod, fix } = await committed();
    (fix['curriculum.json']['programs'] as Json[])[0]!['subject'] = 'no_such_subject';
    approve(fix['curriculum.json'], 'example-change', 'test_fixture');

    expect(problemsOf(prod, fix)).toContainEqual(
      expect.stringContaining('names unknown subject no_such_subject'),
    );
  });

  it('takes the fixture subjects although the production file has none (task 22b)', async () => {
    const { set } = await loadRefdata({ fixtures: { nodeEnv: 'test' } });
    expect(set.curriculum.subjects?.map((subject) => subject.code)).toContain('digital_skills');
    const rows = refdataRows(set);
    expect(rows.get('curriculum.subjects')).toContainEqual({
      code: 'digital_skills',
      name: 'Example Subject Digital Skills',
    });
    expect(rows.get('curriculum.programs')?.[0]).toMatchObject({ subject_code: 'digital_skills' });
  });

  it('fails a published privacy notice without its text file (fix round 1, D1)', async () => {
    const { prod } = await committed();
    prod['privacy.json']['notices'] = [
      {
        id: '019b2a03-0000-7000-8000-000000000999',
        code: 'example_notice',
        title: 'Example notice',
        versions: [
          {
            id: '019b2a03-0000-7000-8000-000000000998',
            versionNo: 1,
            locale: 'en',
            countryCode: null,
            fileId: null,
            effectiveFrom: '2027-01-01',
            status: 'published',
            purposes: ['marketing'],
          },
        ],
      },
    ];

    expect(problemsOf(prod)).toContainEqual(
      expect.stringContaining('is published without its text file'),
    );
  });

  it('fails a published privacy notice without its textSha256 (the reviewed JSON pins the text)', async () => {
    const { prod, fix } = await committed();
    const versions = (fix['privacy.json']['notices'] as Json[]).flatMap(
      (n) => n['versions'] as Json[],
    );
    delete versions[0]!['textSha256'];
    expect(problemsOf(prod, fix)).toContainEqual(
      expect.stringContaining('is published without its textSha256'),
    );
  });

  it('refuses a fixture notice text that no longer matches its textSha256', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'refdata-fixtures-'));
    await cp(REFDATA_FIXTURES_DIR, dir, { recursive: true });
    const [file] = await readdir(join(dir, 'files'));
    await writeFile(join(dir, 'files', file!), 'Example changed text, fake.');
    await expect(loadRefdata({ fixtures: { nodeEnv: 'test', dir } })).rejects.toThrow(
      /does not match textSha256/,
    );
  });

  it.each([
    [
      'an unknown permission',
      (prod: Files) => {
        (roleNamed(prod, 'counsellor')['permissions'] as string[]).push('core.example.unknown');
        approve(prod['role-catalog.json'], 'example-change');
      },
      'holds unknown permission core.example.unknown',
    ],
    [
      'a second approver on an unprivileged role',
      (prod: Files) => {
        roleNamed(prod, 'cms_editor')['grantNeedsSecondApprover'] = true;
        approve(prod['role-catalog.json'], 'example-change');
      },
      'needs a second approver but is not privileged',
    ],
  ])('fails %s', async (_label, change, message) => {
    const { prod } = await committed();
    change(prod);

    expect(problemsOf(prod)).toContainEqual(expect.stringContaining(message));
  });

  describe('authorization matrix (task 16, SRS §30, Decisions 20)', () => {
    const ROLES = [
      'academic_board',
      'registrar',
      'legal_counsel',
      'security_officer',
      'franchise_director',
    ];
    const AREAS = [
      'franchise_disclosure',
      'registration',
      'education_licensing',
      'consumer_protection',
      'tax',
      'privacy',
      'employment',
      'ai_delivery',
    ];
    const signoffs = (people: readonly string[] = ['a', 'b', 'c', 'd', 'e']) =>
      ROLES.map((role, index) => ({
        role,
        signatory: `fixture_signatory_${people[index]}`,
        signedOn: '2026-12-22',
      }));
    const review = (areas: readonly string[] = AREAS) =>
      areas.map((area) => ({
        area,
        outcome: 'cleared',
        evidenceRef: `evidence/${area}`,
        reviewedOn: '2026-12-22',
      }));

    /** The fixture XA policy as an approved new version, changed by `change`. */
    function approvedPolicy(fix: Files, change: (policy: Json) => void): void {
      const policy: Json = {
        ...(fix['compliance.json']['countryPolicies'] as Json[])[0]!,
        id: '019b2a02-0000-7000-8000-000000000998',
        versionNo: 2,
        launchStatus: 'approved',
        legalReview: review(),
        signoffs: signoffs(),
      };
      change(policy);
      (fix['compliance.json']['countryPolicies'] as Json[]).push(policy);
      approve(fix['compliance.json'], 'example-change', 'test_fixture');
    }

    it('accepts an approved country with a full cleared review and five distinct signatories', async () => {
      const { prod, fix } = await committed();
      approvedPolicy(fix, () => undefined);

      expect(problemsOf(prod, fix)).toEqual([]);
    });

    it.each([
      [
        'a legal-review area missing',
        (policy: Json) => {
          policy['legalReview'] = review(AREAS.filter((area) => area !== 'ai_delivery'));
        },
        'without a cleared legal review of ai_delivery',
      ],
      [
        'an area not cleared',
        (policy: Json) => {
          (policy['legalReview'] as Json[])[0]!['outcome'] = 'not_cleared';
        },
        'without a cleared legal review of franchise_disclosure',
      ],
      [
        'four signatories',
        (policy: Json) => {
          policy['signoffs'] = signoffs().slice(0, 4);
        },
        'approved without five distinct signatories',
      ],
      [
        'one person signing two roles',
        (policy: Json) => {
          policy['signoffs'] = signoffs(['a', 'b', 'c', 'd', 'a']);
        },
        'signatory fixture_signatory_a repeats',
      ],
    ])('fails an approved country with %s', async (_label, change, message) => {
      const { prod, fix } = await committed();
      approvedPolicy(fix, change);

      expect(problemsOf(prod, fix)).toContainEqual(expect.stringContaining(message));
    });

    it('fails a program authorization without five distinct signatories', async () => {
      const { prod, fix } = await committed();
      const authorization = (fix['compliance.json']['programAuthorizations'] as Json[])[0]!;
      authorization['signoffs'] = signoffs().slice(1);
      approve(fix['compliance.json'], 'example-change', 'test_fixture');

      expect(problemsOf(prod, fix)).toContainEqual(
        expect.stringContaining('needs five distinct signatories, one per role'),
      );
    });

    it('fails a role signed twice', async () => {
      const { prod, fix } = await committed();
      const authorization = (fix['compliance.json']['programAuthorizations'] as Json[])[0]!;
      const list = signoffs();
      list[4] = { ...list[4]!, role: 'registrar' };
      authorization['signoffs'] = list;
      approve(fix['compliance.json'], 'example-change', 'test_fixture');

      expect(problemsOf(prod, fix)).toContainEqual(
        expect.stringContaining('sign-off role registrar repeats'),
      );
    });

    it('keeps fixture and production signatories apart (Decisions 25, Q-29)', async () => {
      const { prod, fix } = await committed();
      const fixture = (fix['compliance.json']['programAuthorizations'] as Json[])[0]!;
      (fixture['signoffs'] as Json[])[0]!['signatory'] = 'real_person_handle';
      approve(fix['compliance.json'], 'example-change', 'test_fixture');
      prod['compliance.json']['programAuthorizations'] = [
        { ...fixture, id: '019b2a02-0000-7000-8000-000000000997', signoffs: signoffs() },
      ];
      approve(prod['compliance.json'], 'example-change');

      const problems = problemsOf(prod, fix);
      expect(problems).toContainEqual(
        expect.stringContaining(
          'fixtures/compliance.json: fixture signatory real_person_handle must start with fixture_',
        ),
      );
      expect(problems).toContainEqual(
        expect.stringContaining(
          'compliance.json: signatory fixture_signatory_a uses the fixture prefix',
        ),
      );
    });
  });

  it('fails a fixture territory in an unknown country', async () => {
    const { prod, fix } = await committed();
    (fix['territories.json']['territories'] as Json[])[0]!['countryCode'] = 'XB';

    expect(problemsOf(prod, fix)).toContainEqual(
      expect.stringContaining('names an unknown country'),
    );
  });

  it("fails a country territory whose area code is not its country code (the gate's root area, task 20)", async () => {
    const { prod, fix } = await committed();
    (fix['territories.json']['territories'] as Json[])[0]!['areaCode'] = 'ROOT';

    expect(problemsOf(prod, fix)).toContainEqual(
      expect.stringContaining("a country's area code is its country code"),
    );
  });

  it('derives rows with fixed ids, conflicts stored once with the lower id first, and the territory closure', async () => {
    const rows = refdataRows((await loadRefdata({ fixtures: { nodeEnv: 'test' } })).set);

    for (const conflict of rows.get('core.role_conflicts')!) {
      expect(String(conflict['role_a_id']) < String(conflict['role_b_id'])).toBe(true);
    }
    const closure = rows.get('franchise.territory_closure')!;
    const territories = rows.get('franchise.territories')!;
    // Each area is its own ancestor at depth 0; each region also has the country at depth 1.
    expect(closure.filter((row) => row['depth'] === 0)).toHaveLength(territories.length);
    expect(closure.filter((row) => row['depth'] === 1)).toHaveLength(territories.length - 1);
  });

  it('hashes equal data equally, whatever the key order', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
  });
});

describe('refdata:apply write target (fix rounds 1 and 2, S3, R2-S1, R2-S2)', () => {
  const local = 'postgresql://app_refdata_sync:example@127.0.0.1:5432/ivu';
  const remote = 'postgresql://app_refdata_sync:example@db.example.com:5432/ivu_staging';

  it('writes to this machine without a target outside production', () => {
    expect(refdataTargetProblem(local, undefined, 'development')).toBeUndefined();
  });

  it('needs the target for every production write, even to a local host (a tunnel)', () => {
    expect(refdataTargetProblem(local, undefined, 'production')).toContain(
      'in production needs --target ivu@127.0.0.1',
    );
    expect(refdataTargetProblem(local, 'ivu@127.0.0.1', 'production')).toBeUndefined();
  });

  it('refuses another host without --target', () => {
    expect(refdataTargetProblem(remote, undefined, 'development')).toContain(
      'needs --target ivu_staging@db.example.com',
    );
  });

  it('refuses a target that does not match the URL', () => {
    expect(refdataTargetProblem(remote, 'ivu@db.example.com', 'production')).toContain(
      'does not match',
    );
    expect(refdataTargetProblem(local, 'ivu@db.example.com', 'test')).toContain('does not match');
  });

  it('writes to another host with the matching target', () => {
    expect(
      refdataTargetProblem(remote, 'ivu_staging@db.example.com', 'production'),
    ).toBeUndefined();
  });

  it.each([
    ['host', `${local}?host=db.example.com`],
    ['user', `${local}?user=app_migrator`],
    ['dbname', `${local}?dbname=other`],
  ])('refuses a URL whose %s parameter could redirect the connection', (_name, url) => {
    expect(connectionUrlProblem(url)).toContain('may carry only');
    expect(refdataTargetProblem(url, undefined, 'development')).toContain('may carry only');
    expect(isLocalDatabaseUrl(url)).toBe(false);
  });

  it('accepts sslmode and application_name', () => {
    expect(
      connectionUrlProblem(`${remote}?sslmode=verify-full&application_name=x`),
    ).toBeUndefined();
  });

  it('sends the fake fixture rows only to a local database and never with --target', () => {
    expect(fixturesTargetProblem(local, undefined)).toBeUndefined();
    expect(fixturesTargetProblem(remote, undefined)).toContain(
      'only to a database on this machine',
    );
    expect(fixturesTargetProblem(local, 'ivu@127.0.0.1')).toContain('never goes with --target');
    expect(fixturesTargetProblem(`${local}?host=db.example.com`, undefined)).toContain(
      'only to a database on this machine',
    );
  });
});
