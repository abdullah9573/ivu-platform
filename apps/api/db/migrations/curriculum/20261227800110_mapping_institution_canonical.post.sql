-- Post-deploy half of 20261227800010 (Milestone 1 task 56; database design
-- D20): the canonical institution check of equivalence mappings is
-- validated. The production file holds no mapping; the fixtures are
-- canonical.

ALTER TABLE curriculum.equivalence_mappings
  VALIDATE CONSTRAINT equivalence_mappings_institution_canonical;
