-- Post-deploy half of the offboarding export constraints (Milestone 1 task
-- 52; database design D20; pre-deploy half 20261230800100): the recipient's
-- foreign key and the checks on core.data_exports were added NOT VALID
-- before the deploy and are validated here. No existing row has a
-- recipient or a lawful basis and no offboarding export existed before the
-- deploy, so the validation finds nothing to refuse.

ALTER TABLE core.data_exports VALIDATE CONSTRAINT data_exports_recipient_fk;
ALTER TABLE core.data_exports VALIDATE CONSTRAINT data_exports_lawful_basis_pair;
ALTER TABLE core.data_exports VALIDATE CONSTRAINT data_exports_offboarding_recipient;
ALTER TABLE core.data_exports VALIDATE CONSTRAINT data_exports_offboarding_lawful_basis;
