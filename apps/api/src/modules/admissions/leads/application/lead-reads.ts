import type { Lead, LeadForm, LeadPage, LeadStatus } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { readTenantCountry } from '../../../tenancy/index.js';
import {
  encodeIdCursor,
  withTransactionContext,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { readProgramVersionFacts } from '../../catalog/infrastructure/program-facts.js';
import { LEAD_CONTACT_PURPOSE, leadContext, type LeadCaller } from './lead-access.js';
import {
  LEAD_SELECT,
  currentConsents,
  currentLeadNotice,
  readLeadIn,
  toLead,
  type LeadRow,
} from './lead-rows.js';

// Reading the tenant's leads and the add-lead form (Milestone 1 task 23).

/** One lead of the path's tenant; another tenant's id answers 404 (API-2). */
export async function readLead(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: LeadCaller,
  tenantId: string,
  leadId: string,
): Promise<Lead> {
  return withTransactionContext(db, leadContext(caller, tenantId), (tx) =>
    readLeadIn(tx, keyStore, caller.personId, tenantId, leadId),
  );
}

/** The lead a write returned, re-read in the caller's scope. */
export async function readLeadAfter(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: LeadCaller,
  tenantId: string,
  outcome: IdempotentOutcome<string>,
): Promise<Lead> {
  const leadId = outcome.result.resourceId;
  if (leadId === null) throw new Error('admissions.lead_result_invalid');
  return readLead(db, keyStore, caller, tenantId, leadId);
}

/** The tenant's leads, newest first, in keyset pages (D19). */
export async function listLeads(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: LeadCaller,
  tenantId: string,
  query: { readonly limit: number; readonly beforeId?: string; readonly status?: LeadStatus },
): Promise<LeadPage> {
  return withTransactionContext(db, leadContext(caller, tenantId), async (tx) => {
    const result = await tx.execute<LeadRow>(
      sql`${LEAD_SELECT}
           WHERE l.tenant_id = ${tenantId}::uuid
             ${query.status === undefined ? sql`` : sql`AND l.status = ${query.status}`}
             ${query.beforeId === undefined ? sql`` : sql`AND l.id < ${query.beforeId}::uuid`}
           ORDER BY l.id DESC
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const consents = await currentConsents(
      tx,
      tenantId,
      rows.map((row) => row.id),
    );
    const items: Lead[] = [];
    for (const row of rows) {
      items.push(await toLead(keyStore, caller.personId, row, consents.get(row.id)));
    }
    const last = rows.at(-1);
    return {
      items,
      nextCursor:
        result.rows.length > query.limit && last !== undefined ? encodeIdCursor(last.id) : null,
    };
  });
}

/**
 * What the add-lead form offers: the franchise's catalog entries and the
 * notice version to show before the person agrees to be contacted. The
 * newest published notice in effect that covers the lead purpose is shown;
 * null when none is published (then no lead can be added).
 */
export async function leadForm(
  db: Database,
  caller: LeadCaller,
  tenantId: string,
): Promise<LeadForm> {
  const context = leadContext(caller, tenantId);
  // The country reads only core, in its own transaction (D9).
  const countryCode = await withTransactionContext(db, context, (tx) =>
    readTenantCountry(tx, tenantId),
  );
  // The franchise's entries published now (task 22), then their program
  // names from curriculum in a transaction of its own (D9).
  const entries = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ id: string; program_version_id: string }>(
      sql`SELECT e.id::text, e.program_version_id::text FROM admissions.catalog_entries e
           WHERE e.tenant_id = ${tenantId}::uuid AND e.status = 'published'
             AND e.published_from <= pg_catalog.now()
             AND (e.published_to IS NULL OR e.published_to > pg_catalog.now())
           ORDER BY e.id LIMIT 500`,
    );
    return result.rows;
  });
  const programs = await readProgramVersionFacts(db, context, [
    ...new Set(entries.map((entry) => entry.program_version_id)),
  ]);
  return withTransactionContext(db, context, async (tx) => {
    const notice = await currentLeadNotice(tx, countryCode);
    return {
      catalogEntries: entries.flatMap((entry) => {
        const program = programs.get(entry.program_version_id);
        return program === undefined ? [] : [{ id: entry.id, title: program.name }];
      }),
      notice:
        notice === undefined
          ? null
          : {
              noticeVersionId: notice.id,
              purposeCode: LEAD_CONTACT_PURPOSE,
              title: notice.title,
              versionNo: Number(notice.version_no),
              locale: notice.locale,
            },
    };
  });
}
