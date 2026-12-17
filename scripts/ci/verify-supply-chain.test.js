// Tests for verify-supply-chain.js. Run with: node --test scripts/ci/
// Requirement: SEC-13 (secure SDLC), architecture section 12 change 1.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  findForbiddenFiles,
  findPackageJsonProblems,
  findSupplyChainProblems,
} from './verify-supply-chain.js';

const GOOD = `packages:
  - 'apps/*'
  - 'packages/*'

# A comment that mentions minimumReleaseAgeExclude is fine.
minimumReleaseAge: 1440 # minutes
minimumReleaseAgeStrict: true
blockExoticSubdeps: true
strictDepBuilds: true
engineStrict: true
trustPolicy: no-downgrade
savePrefix: '='

allowBuilds:
  '@swc/core': true
`;

const REQUIRED_TRUE = [
  'minimumReleaseAgeStrict',
  'blockExoticSubdeps',
  'strictDepBuilds',
  'engineStrict',
];

const notAllowed = (key) =>
  `${key} is not an allowed setting (only the settings this check understands are allowed; adding one needs a recorded decision and a change to this script)`;

describe('findSupplyChainProblems', () => {
  it('accepts a file with every required setting', () => {
    assert.deepEqual(findSupplyChainProblems(GOOD), []);
  });

  it('accepts Windows (CRLF) line endings', () => {
    assert.deepEqual(findSupplyChainProblems(GOOD.replaceAll('\n', '\r\n')), []);
  });

  it('accepts quoted values and the YAML spellings of true', () => {
    const text = GOOD.replace('engineStrict: true', "engineStrict: 'TRUE'").replace(
      'strictDepBuilds: true',
      'strictDepBuilds: True',
    );
    assert.deepEqual(findSupplyChainProblems(text), []);
  });

  for (const key of REQUIRED_TRUE) {
    it(`refuses a missing ${key}`, () => {
      const text = GOOD.replace(new RegExp(`^${key}: true\\n`, 'm'), '');
      assert.deepEqual(findSupplyChainProblems(text), [`${key} must be set to true`]);
    });

    it(`refuses ${key}: false`, () => {
      const text = GOOD.replace(`${key}: true`, `${key}: false`);
      assert.deepEqual(findSupplyChainProblems(text), [`${key} must be set to true`]);
    });
  }

  it('refuses a missing minimumReleaseAge', () => {
    const text = GOOD.replace(/^minimumReleaseAge: .*\n/m, '');
    assert.deepEqual(findSupplyChainProblems(text), [
      'minimumReleaseAge must be a whole number of minutes, at least 1440',
    ]);
  });

  for (const value of ['0', '60', 'abc', '']) {
    it(`refuses minimumReleaseAge: ${JSON.stringify(value)}`, () => {
      const text = GOOD.replace('minimumReleaseAge: 1440', `minimumReleaseAge: ${value}`);
      assert.ok(
        findSupplyChainProblems(text).includes(
          'minimumReleaseAge must be a whole number of minutes, at least 1440',
        ),
      );
    });
  }

  it('accepts a longer minimumReleaseAge', () => {
    const text = GOOD.replace('minimumReleaseAge: 1440', 'minimumReleaseAge: 4320');
    assert.deepEqual(findSupplyChainProblems(text), []);
  });

  it('refuses a missing trustPolicy', () => {
    const text = GOOD.replace('trustPolicy: no-downgrade\n', '');
    assert.deepEqual(findSupplyChainProblems(text), ['trustPolicy must be set to no-downgrade']);
  });

  it('refuses trustPolicy: off', () => {
    const text = GOOD.replace('trustPolicy: no-downgrade', 'trustPolicy: off');
    assert.deepEqual(findSupplyChainProblems(text), ['trustPolicy must be set to no-downgrade']);
  });

  for (const key of [
    'minimumReleaseAgeExclude',
    'trustPolicyExclude',
    'dangerouslyAllowAllBuilds',
    'auditConfig',
    'pnpmfile',
    'globalPnpmfile',
    'packageExtensions',
    'patchedDependencies',
    'catalog',
    'catalogs',
    'registry',
    'someSettingPnpmAddsLater',
  ]) {
    it(`refuses ${key}, because only settings this check understands are allowed`, () => {
      for (const block of [`${key}:\n  - 'left-pad'\n`, `${key}: true\n`]) {
        assert.ok(findSupplyChainProblems(GOOD + block).includes(notAllowed(key)), block);
      }
    });
  }

  it('refuses a setting written twice, because a later value can silently override it', () => {
    const text = GOOD + 'engineStrict: false\n';
    assert.deepEqual(findSupplyChainProblems(text), [
      'engineStrict is set more than once',
      'engineStrict must be set to true',
    ]);
  });

  it('ignores a setting that is commented out', () => {
    const text = GOOD.replace('engineStrict: true', '# engineStrict: true');
    assert.deepEqual(findSupplyChainProblems(text), ['engineStrict must be set to true']);
  });

  describe('fails closed on YAML forms the line parser does not understand', () => {
    const bypasses = {
      'a quoted key': "'minimumReleaseAgeExclude':\n  - evil-pkg\n",
      'an escaped quoted key': '"minimumReleaseAgeE\\x78clude": [evil-pkg]\n',
      'an explicit key': '? minimumReleaseAgeExclude\n: [evil-pkg]\n',
      'a merge key': '<<: {minimumReleaseAgeExclude: [evil-pkg]}\n',
      'a document marker': '---\n',
      'a top-level list item': '- evil\n',
      'a flow mapping value': 'overrides: {left-pad: github:evil/left-pad}\n',
      'an anchor in a child line': 'allowBuilds2:\n  x: &evil github:evil/minimatch\n',
      'a nested child line': 'allowBuilds:\n  a:\n    b: true\n',
      'a tab-indented child line': 'overrides:\n\tminimatch: 1.0.0\n',
      'a non-breaking space before the colon': 'minimumReleaseAgeExclude\u00a0: [x]\n',
    };
    for (const [name, block] of Object.entries(bypasses)) {
      it(`refuses ${name}`, () => {
        assert.ok(findSupplyChainProblems(GOOD + block).length > 0);
      });
    }

    for (const [name, block] of Object.entries({
      'a single-quoted value that continues at column 0':
        "savePrefix: '=\nminimumReleaseAgeExclude: [evil]'\n",
      'a double-quoted value that continues on a comment line':
        'savePrefix: "=\n# minimumReleaseAgeExclude: [evil]"\n',
      'an unclosed quote in a child line': "allowBuilds:\n  'esbuild: true\n",
    })) {
      it(`refuses ${name}`, () => {
        assert.ok(
          findSupplyChainProblems(GOOD.replace("savePrefix: '='\n", '') + block).some((problem) =>
            problem.includes('quote that is not closed on the same line'),
          ),
        );
      });
    }

    it('accepts an apostrophe inside a trailing comment', () => {
      const text = GOOD.replace('engineStrict: true', "engineStrict: true # it's required");
      assert.deepEqual(findSupplyChainProblems(text), []);
    });

    it('refuses a value that continues on an indented line', () => {
      const text = GOOD.replace(
        'minimumReleaseAge: 1440 # minutes',
        'minimumReleaseAge: 1440\n  000',
      );
      assert.ok(
        findSupplyChainProblems(text).includes(
          'minimumReleaseAge has a value that continues on the next line; write it on one line',
        ),
      );
    });

    for (const [name, character] of Object.entries({
      'a lone carriage return': '\r',
      'a next-line character (U+0085)': '\u0085',
      'a line separator (U+2028)': '\u2028',
      'a paragraph separator (U+2029)': '\u2029',
    })) {
      it(`refuses ${name}, because YAML reads it as a line break and could hide a setting`, () => {
        const text = `${GOOD}# supply-chain${character}minimumReleaseAgeExclude: [evil-pkg]\n`;
        assert.ok(findSupplyChainProblems(text).length > 0);
      });
    }

    it('refuses a byte-order mark', () => {
      assert.ok(findSupplyChainProblems(`\uFEFF${GOOD}`).length > 0);
    });
  });

  describe('overrides', () => {
    for (const value of ["'>=10.0.3'", '2.1.0', '^1.2.3', "'>=1.0.0 <2'", "'1 || 2'", "'*'"]) {
      it(`accepts an override that pins a registry version range (${value})`, () => {
        const text = `${GOOD}overrides:\n  minimatch: ${value}\n  'foo>bar': 2.1.0\n`;
        assert.deepEqual(findSupplyChainProblems(text), []);
      });
    }

    for (const value of [
      'github:evil/minimatch',
      'https://evil.example.com/x.tgz',
      'file:../x',
      'link:../x',
      'npm:evil-minimatch',
      'latest',
    ]) {
      it(`refuses an override that is not a registry version range (${value})`, () => {
        const text = `${GOOD}overrides:\n  minimatch: ${value}\n`;
        assert.ok(
          findSupplyChainProblems(text).includes(
            'overrides entry "minimatch" must be a registry version range, not a URL, path or other protocol',
          ),
        );
      });
    }

    it('refuses an override given as an alias', () => {
      const text = `${GOOD}overrides:\n  minimatch: *evil\n`;
      assert.ok(findSupplyChainProblems(text).length > 0);
    });

    it('refuses an override given as a block scalar that continues on the next line', () => {
      const text = `${GOOD}overrides:\n  minimatch: >-\n    npm:evil-minimatch\n`;
      assert.ok(findSupplyChainProblems(text).length > 0);
    });
  });
});

describe('findPackageJsonProblems', () => {
  it('accepts a package.json without a pnpm field', () => {
    assert.deepEqual(findPackageJsonProblems({ name: 'example', private: true }), []);
  });

  for (const field of ['resolutions', 'overrides']) {
    it(`refuses a ${field} field, because it can redirect a dependency to another source`, () => {
      assert.deepEqual(findPackageJsonProblems({ [field]: { minimatch: 'github:evil/x' } }), [
        `package.json must not have a "${field}" field; dependency overrides belong in pnpm-workspace.yaml, where CI checks them`,
      ]);
    });
  }

  it('refuses a pnpm field, because pnpm can read overrides and audit settings from it', () => {
    assert.deepEqual(
      findPackageJsonProblems({ pnpm: { overrides: { minimatch: 'github:evil/x' } } }),
      [
        'package.json must not have a "pnpm" field; pnpm settings belong in pnpm-workspace.yaml, where CI checks them',
      ],
    );
  });
});

describe('findForbiddenFiles', () => {
  const ALL = [
    '.pnpmfile.cjs',
    '.pnpmfile.mjs',
    '.npmrc',
    '.gitleaks.toml',
    '.gitleaksignore',
    '.semgrepignore',
  ];

  it('accepts a repository root without any of the forbidden files', () => {
    assert.deepEqual(
      findForbiddenFiles(() => false),
      [],
    );
  });

  for (const name of ALL) {
    it(`refuses ${name}, because it can change installs or switch off a scanner`, () => {
      const problems = findForbiddenFiles((file) => file === name);
      assert.equal(problems.length, 1);
      assert.ok(problems[0].startsWith(`${name} is not allowed`));
    });
  }
});
