-- What the email job reads in core (Milestone 1 task 7; database design D3,
-- D14, D17; threat model VK-2). Every read runs as app_worker in a
-- transaction scoped to the job's tenant only, under row-level security:
--
-- - core.role_grants: the role and the state of a grant, so the job re-reads
--   its source row and sends nothing for a grant that is no longer current;
-- - core.person_tenant_links: which persons belong to the job's tenant; the
--   two policies below and the preferences policy read it;
-- - core.person_pii: only the key id and the email ciphertext of a person
--   linked to the job's tenant. The worker decrypts the address through the
--   key store at send time (metered per principal) and never stores it;
--   names, phone and every other column stay out of reach.
--
-- migration-safety: allow GRANT -- reason: app_worker gets column-level SELECT on grant state, person links and the email ciphertext, under tenant-scoped policies (D14, D17)

GRANT SELECT (role_id, status, revoked_at, valid_to) ON core.role_grants TO app_worker;

GRANT SELECT (tenant_id, person_id, valid_from, valid_to) ON core.person_tenant_links TO app_worker;
CREATE POLICY person_tenant_links_worker_select ON core.person_tenant_links FOR SELECT TO app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

GRANT SELECT (person_id, dek_id, email_enc) ON core.person_pii TO app_worker;
CREATE POLICY person_pii_worker_select ON core.person_pii FOR SELECT TO app_worker
  USING (person_id IN (SELECT l.person_id FROM core.person_tenant_links l
                        WHERE l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
                          AND l.valid_from <= now()
                          AND (l.valid_to IS NULL OR l.valid_to > now())));
