import type { DraftInvoiceRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  personKeyId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { BillingError } from '../../billing/domain/billing-error.js';
import { awardDiscount, lineNet } from '../../billing/domain/billing.js';
import {
  financeContext,
  notFound,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';

// Steps of drafting an invoice (Milestone 1 task 18; database design D5;
// CMS-FIN-01): the bill-to details encrypted under the book's finance key
// before the business transaction, then the invoice, its bill-to row and
// its priced lines inside that transaction.

/** Bytes of a text value to encrypt. */
function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

/**
 * The book's finance data key, created on first use in a transaction of its
 * own (the key store call is not part of a business transaction). A second
 * first use racing this one keeps the winner's key.
 */
export async function ensureBookKey(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: FinanceCaller,
  tenantId: string,
): Promise<string> {
  const read = () =>
    withTransactionContext(db, financeContext(caller), async (tx) => {
      const result = await tx.execute<{ dek_id: string }>(
        sql`SELECT k.dek_id::text FROM finance.book_keys k WHERE k.tenant_id = ${tenantId}::uuid`,
      );
      return result.rows[0]?.dek_id;
    });
  const existing = await read();
  if (existing !== undefined) return existing;
  const dekId = await keyStore.createDataKey();
  await withTransactionContext(db, financeContext(caller), (tx) =>
    tx.execute(
      sql`INSERT INTO finance.book_keys (tenant_id, dek_id)
          VALUES (${tenantId}::uuid, ${dekId}::uuid)
          ON CONFLICT (tenant_id) DO NOTHING`,
    ),
  );
  const chosen = await read();
  if (chosen === undefined) throw notFound();
  return chosen;
}

/** One value encrypted by the key store. */
type Encrypted = Awaited<ReturnType<PersonalDataKeyStore['encrypt']>>;

/** The encrypted bill-to details of a draft and the key they are under. */
export interface EncryptedBillTo {
  readonly dekId: string;
  readonly legalName: Encrypted;
  readonly address: Encrypted | null;
  readonly taxId: Encrypted | null;
}

/** Encrypts the bill-to details under the book's finance key. */
export async function encryptBillTo(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: FinanceWriteRequest,
  billTo: DraftInvoiceRequest['billTo'],
): Promise<EncryptedBillTo> {
  const dek = await ensureBookKey(db, keyStore, request.caller, request.tenantId);
  const keyId = personKeyId(dek);
  const encrypt = (value: string | undefined) =>
    value === undefined ? Promise.resolve(null) : keyStore.encrypt(keyId, utf8(value));
  return {
    dekId: dek,
    legalName: await keyStore.encrypt(keyId, utf8(billTo.legalName)),
    address: await encrypt(billTo.address),
    taxId: await encrypt(billTo.taxId),
  };
}

/** Inserts the draft and its encrypted bill-to row; returns the invoice id. */
export async function insertDraftHeader(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  body: DraftInvoiceRequest,
  billTo: EncryptedBillTo,
): Promise<string> {
  const version = await tx.execute<{ currency: string }>(
    sql`SELECT v.currency FROM finance.fee_schedule_versions v
         WHERE v.tenant_id = ${body.feeTenantId}::uuid
           AND v.id = ${body.feeScheduleVersionId}::uuid`,
  );
  const currency = version.rows[0]?.currency;
  if (currency === undefined) throw notFound();
  // The student stays a loose person reference (D9); sis answered above
  // that the book may bill them (task 28b), or admissions that it may bill
  // the applicant's deposit (Milestone 2 task 5).
  const inserted = await tx.execute<{ id: string }>(
    sql`INSERT INTO finance.invoices (tenant_id, bill_to_person_id, fee_tenant_id,
                                      fee_schedule_version_id, currency,
                                      installment_plan_id, due_on, bill_to_kind,
                                      deposit_condition_id)
        VALUES (${request.tenantId}::uuid, ${body.studentPersonId}::uuid,
                ${body.feeTenantId}::uuid, ${body.feeScheduleVersionId}::uuid, ${currency},
                ${body.installmentPlanId ?? null}::uuid, ${body.dueOn ?? null}::date,
                ${body.depositConditionId === undefined ? 'student' : 'applicant'},
                ${body.depositConditionId ?? null}::uuid)
        RETURNING id::text`,
  );
  const invoiceId = inserted.rows[0]!.id;
  await tx.execute(
    sql`INSERT INTO finance.invoice_bill_to (tenant_id, invoice_id, dek_id, legal_name_enc,
                                             address_enc, tax_id_enc)
        VALUES (${request.tenantId}::uuid, ${invoiceId}::uuid, ${billTo.dekId}::uuid,
                ${Buffer.from(billTo.legalName.bytes)},
                ${billTo.address === null ? null : Buffer.from(billTo.address.bytes)},
                ${billTo.taxId === null ? null : Buffer.from(billTo.taxId.bytes)})`,
  );
  return invoiceId;
}

interface FeeItemRow extends Record<string, unknown> {
  kind: string;
  description: string;
  amount_minor: string;
  tax_code_id: string | null;
}

interface AwardRow extends Record<string, unknown> {
  amount_minor: string | null;
  percent_bp: number | null;
}

type DraftLine = DraftInvoiceRequest['lines'][number];

/** The discount of the line's approved award of this student, if any. */
async function lineDiscount(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  body: DraftInvoiceRequest,
  line: DraftLine,
  gross: bigint,
): Promise<bigint> {
  if (line.studentAwardId === undefined) return 0n;
  const awards = await tx.execute<AwardRow>(
    sql`SELECT a.amount_minor::text, a.percent_bp FROM finance.student_awards a
         WHERE a.tenant_id = ${request.tenantId}::uuid
           AND a.id = ${line.studentAwardId}::uuid AND a.status = 'approved'
           AND a.student_person_id = ${body.studentPersonId}::uuid`,
  );
  const award = awards.rows[0];
  if (award === undefined) throw new BillingError('finance.award_not_applicable');
  return awardDiscount(gross, {
    amountMinor: award.amount_minor === null ? null : BigInt(award.amount_minor),
    percentBp: award.percent_bp,
  });
}

/** Inserts one line: a copy of its fee item, less its award. */
export async function insertDraftLine(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  body: DraftInvoiceRequest,
  invoiceId: string,
  lineNo: number,
  line: DraftLine,
): Promise<void> {
  const items = await tx.execute<FeeItemRow>(
    sql`SELECT f.kind, f.description, f.amount_minor::text, f.tax_code_id::text
          FROM finance.fee_items f
         WHERE f.tenant_id = ${body.feeTenantId}::uuid AND f.id = ${line.feeItemId}::uuid
           AND f.fee_schedule_version_id = ${body.feeScheduleVersionId}::uuid`,
  );
  const item = items.rows[0];
  if (item === undefined) throw new BillingError('finance.fee_item_unknown');
  const unit = BigInt(item.amount_minor);
  const gross = BigInt(line.quantity) * unit;
  const discount = await lineDiscount(tx, request, body, line, gross);
  const net = lineNet(line.quantity, unit, discount);
  await tx.execute(
    sql`INSERT INTO finance.invoice_lines
          (tenant_id, invoice_id, line_no, fee_tenant_id, fee_schedule_version_id,
           fee_item_id, fee_kind, description, quantity, unit_amount_minor,
           discount_minor, student_award_id, amount_minor, tax_code_id)
        VALUES (${request.tenantId}::uuid, ${invoiceId}::uuid, ${lineNo},
                ${body.feeTenantId}::uuid, ${body.feeScheduleVersionId}::uuid,
                ${line.feeItemId}::uuid, ${item.kind}, ${item.description},
                ${line.quantity}, ${unit.toString()}::bigint, ${discount.toString()}::bigint,
                ${line.studentAwardId ?? null}::uuid, ${net.toString()}::bigint,
                ${item.tax_code_id}::uuid)`,
  );
}
