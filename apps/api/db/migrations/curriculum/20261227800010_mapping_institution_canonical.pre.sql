-- The canonical institution of an equivalence mapping (Milestone 1 task 56,
-- push review of PR #109; HEF-02; database design D20): NFKC, only single
-- ASCII spaces as whitespace, no invisible character, nothing to trim, as on
-- admissions.credit_transfer_requests (20261227800000), so the
-- case-insensitive comparison of admissions.matching_equivalence_mappings()
-- matches the normalised source course key. NOT VALID here, validated after
-- the deploy in 20261227800110; the reference-data schema checks the same.

ALTER TABLE curriculum.equivalence_mappings
  ADD CONSTRAINT equivalence_mappings_institution_canonical CHECK (
    pg_catalog.is_normalized(source_institution, 'NFKC')
    AND source_institution !~ '[\t\n\v\f\r\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\u180e\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0000-\U000e0fff]'
    AND source_institution !~ '  '
    AND source_institution = pg_catalog.btrim(source_institution)) NOT VALID;
