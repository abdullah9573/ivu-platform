-- Post-deploy half of the equivalence hardening (Milestone 1 task 56; pre-deploy
-- half 20261227800000; database design D20): the canonical institution
-- check of requests, added NOT VALID before the deploy, is validated here. No real
-- request or mapping exists before the pilot; the fixtures are canonical.

ALTER TABLE admissions.credit_transfer_requests
  VALIDATE CONSTRAINT credit_transfer_requests_institution_canonical;
