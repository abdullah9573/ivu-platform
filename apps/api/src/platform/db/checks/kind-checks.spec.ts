import { checkKind, type ColumnFact, type IndexFact } from './kind-checks.js';
import type { ManifestTable } from './rls-manifest.js';

// The kind C rule of the database checks (Milestone 2 task 13; D2): a
// section-scoped table keys on section_id. Each half of the rule fails on
// its own, so a typo that always or never reports is caught here.

const COLUMNS: ColumnFact[] = ['id', 'section_id', 'author_person_id'].map((column) => ({
  column,
  comment: 'class=internal',
}));
const SECTION_INDEX: IndexFact = {
  index: 'posts_section_idx',
  primary: false,
  first_column: 'section_id',
  columns: ['section_id', 'id'],
};
const PRIMARY: IndexFact = {
  index: 'posts_pkey',
  primary: true,
  first_column: 'id',
  columns: ['id'],
};

function sectionFindings(entry: ManifestTable, indexes: readonly IndexFact[]): string[] {
  const found: string[] = [];
  checkKind(entry, COLUMNS, indexes, [], [], (check, _subject, message) => {
    if (check === 'section-key') found.push(message);
  });
  return found;
}

const ENTRY: ManifestTable = {
  table: 'integrations.posts',
  kind: 'C',
  scopeColumns: ['section_id', 'author_person_id'],
  grants: {},
};

describe('kind C database check (M2-13)', () => {
  it('passes a table that names section_id and has an index leading with it', () => {
    expect(sectionFindings(ENTRY, [PRIMARY, SECTION_INDEX])).toEqual([]);
  });

  it('refuses an entry that does not name section_id as a scope column', () => {
    expect(
      sectionFindings({ ...ENTRY, scopeColumns: ['author_person_id'] }, [PRIMARY, SECTION_INDEX]),
    ).toEqual(['a kind C table lists section_id among its scope columns']);
  });

  it('refuses a table without an index leading with section_id', () => {
    expect(sectionFindings(ENTRY, [PRIMARY])).toEqual(['no index starts with section_id']);
  });
});
