import { Controller, Get, Header, Inject, Param, Query } from '@nestjs/common';
import {
  AccountingPeriodPageSchema,
  JournalEntryPageSchema,
  JournalEntryParamsSchema,
  JournalEntrySchema,
  LedgerAccountPageSchema,
  LedgerAccountParamsSchema,
  LedgerAccountSchema,
  LedgerTenantParamsSchema,
  ListAccountingPeriodsQuerySchema,
  ListJournalEntriesQuerySchema,
  ListLedgerAccountsQuerySchema,
  type AccountingPeriodPage,
  type JournalEntry,
  type JournalEntryPage,
  type LedgerAccount,
  type LedgerAccountPage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  CurrentAuthorization,
  CurrentPrincipal,
  RequirePermission,
  decodeIdCursor,
  pageOf,
  type DatabaseClients,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  ledgerCaller,
  listAccountingPeriods,
  listJournalEntries,
  listLedgerAccounts,
  readJournalEntry,
  readLedgerAccount,
} from '../application/ledger-reads.js';

// The ledger read routes of one book (Milestone 1 task 17; CMS-FIN-02;
// SEC-02, TEN-01; threat model API-1, API-2, API-7). Read only: the ledger
// is written only by the posting function, from finance domain services.
// Every route checks `finance.ledger.read` on the tenant in the path
// (OpenFGA through the policy guard; a tenant outside the caller's subtree
// answers 404) and reads under RLS in the caller's own scope. Ledger data
// is confidential: never cached.

/** Path of the book's routes. */
export class LedgerTenantParamsDto extends createZodDto(LedgerTenantParamsSchema) {}
/** Path of the routes on one account. */
export class LedgerAccountParamsDto extends createZodDto(LedgerAccountParamsSchema) {}
/** Path of the routes on one journal entry. */
export class JournalEntryParamsDto extends createZodDto(JournalEntryParamsSchema) {}
/** Query of GET .../ledger/accounts. */
export class ListLedgerAccountsQueryDto extends createZodDto(ListLedgerAccountsQuerySchema) {}
/** Query of GET .../ledger/journal-entries. */
export class ListJournalEntriesQueryDto extends createZodDto(ListJournalEntriesQuerySchema) {}
/** Query of GET .../ledger/periods. */
export class ListAccountingPeriodsQueryDto extends createZodDto(ListAccountingPeriodsQuerySchema) {}

/** The tenant object of these routes: the book in the path (OpenFGA decides). */
const BOOK = { type: 'tenant', from: 'param', name: 'tenantId' } as const;

function afterIdOf(cursor: string | undefined): { afterId?: string } {
  return cursor === undefined ? {} : { afterId: decodeIdCursor(cursor) };
}

@Controller('tenants/:tenantId/ledger')
export class LedgerController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('accounts')
  @RequirePermission('finance.ledger.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List the ledger accounts of a book with their balances (keyset pages)',
    status: 200,
    response: LedgerAccountPageSchema,
    errors: [403, 404, 503],
  })
  async listAccounts(
    @Param() params: LedgerTenantParamsDto,
    @Query() query: ListLedgerAccountsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<LedgerAccountPage> {
    const rows = await listLedgerAccounts(
      this.api.reader,
      ledgerCaller(principal, authorization),
      params.tenantId,
      { ...query, ...afterIdOf(query.cursor) },
    );
    return pageOf(rows, query.limit);
  }

  @Get('accounts/:accountId')
  @RequirePermission('finance.ledger.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one ledger account of a book with its balance',
    status: 200,
    response: LedgerAccountSchema,
    errors: [403, 404, 503],
  })
  async readAccount(
    @Param() params: LedgerAccountParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<LedgerAccount> {
    return readLedgerAccount(
      this.api.reader,
      ledgerCaller(principal, authorization),
      params.tenantId,
      params.accountId,
    );
  }

  @Get('journal-entries')
  @RequirePermission('finance.ledger.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List the journal entries of a book (keyset pages, without lines)',
    status: 200,
    response: JournalEntryPageSchema,
    errors: [403, 404, 503],
  })
  async listEntries(
    @Param() params: LedgerTenantParamsDto,
    @Query() query: ListJournalEntriesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<JournalEntryPage> {
    const rows = await listJournalEntries(
      this.api.reader,
      ledgerCaller(principal, authorization),
      params.tenantId,
      { ...query, ...afterIdOf(query.cursor) },
    );
    return pageOf(rows, query.limit);
  }

  @Get('journal-entries/:entryId')
  @RequirePermission('finance.ledger.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one journal entry of a book with its lines',
    status: 200,
    response: JournalEntrySchema,
    errors: [403, 404, 503],
  })
  async readEntry(
    @Param() params: JournalEntryParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<JournalEntry> {
    return readJournalEntry(
      this.api.reader,
      ledgerCaller(principal, authorization),
      params.tenantId,
      params.entryId,
    );
  }

  @Get('periods')
  @RequirePermission('finance.ledger.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List the accounting periods of a book (keyset pages)',
    status: 200,
    response: AccountingPeriodPageSchema,
    errors: [403, 404, 503],
  })
  async listPeriods(
    @Param() params: LedgerTenantParamsDto,
    @Query() query: ListAccountingPeriodsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<AccountingPeriodPage> {
    const rows = await listAccountingPeriods(
      this.api.reader,
      ledgerCaller(principal, authorization),
      params.tenantId,
      { ...query, ...afterIdOf(query.cursor) },
    );
    return pageOf(rows, query.limit);
  }
}
