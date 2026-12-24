import {
  DecideAdjustmentRequestSchema,
  DecideStatementVoidRequestSchema,
  ImportStatementRequestSchema,
  ListReconciliationItemsQuerySchema,
  ProviderAccountParamsSchema,
  ProviderStatementParamsSchema,
  ReconciliationAdjustmentParamsSchema,
  ReconciliationOpeningParamsSchema,
  ReconciliationRunParamsSchema,
  ReconciliationTenantParamsSchema,
  RequestAdjustmentRequestSchema,
  RequestOpeningRequestSchema,
  RequestStatementVoidRequestSchema,
  StatementVoidParamsSchema,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';

// Request DTOs of the reconciliation routes (Milestone 1 task 32), kept apart
// from the controller so it stays within the size rule (SIZE-1).

/** Path of the book's reconciliation routes. */
export class ReconciliationTenantParamsDto extends createZodDto(ReconciliationTenantParamsSchema) {}
/** Path of the routes on one statement. */
export class ProviderStatementParamsDto extends createZodDto(ProviderStatementParamsSchema) {}
/** Path of the routes on one run. */
export class ReconciliationRunParamsDto extends createZodDto(ReconciliationRunParamsSchema) {}
/** Path of the routes on one adjustment. */
export class ReconciliationAdjustmentParamsDto extends createZodDto(
  ReconciliationAdjustmentParamsSchema,
) {}
/** Body of POST .../provider-statements. */
export class ImportStatementDto extends createZodDto(ImportStatementRequestSchema) {}
/** Body of POST .../reconciliation-runs/{runId}/adjustments. */
export class RequestAdjustmentDto extends createZodDto(RequestAdjustmentRequestSchema) {}
/** Body of POST .../reconciliation-adjustments/{adjustmentId}/decision. */
export class DecideAdjustmentDto extends createZodDto(DecideAdjustmentRequestSchema) {}
/** Path of a provider account's routes. */
export class ProviderAccountParamsDto extends createZodDto(ProviderAccountParamsSchema) {}
/** Path of the routes on one opening cutoff. */
export class ReconciliationOpeningParamsDto extends createZodDto(
  ReconciliationOpeningParamsSchema,
) {}
/** Body of POST .../reconciliation-openings. */
export class RequestOpeningDto extends createZodDto(RequestOpeningRequestSchema) {}
/** Path of the routes on one statement void. */
export class StatementVoidParamsDto extends createZodDto(StatementVoidParamsSchema) {}
/** Body of POST .../provider-statements/{statementId}/voids. */
export class RequestStatementVoidDto extends createZodDto(RequestStatementVoidRequestSchema) {}
/** Body of POST .../statement-voids/{voidId}/decision. */
export class DecideStatementVoidDto extends createZodDto(DecideStatementVoidRequestSchema) {}
/** Query of GET .../reconciliation-items. */
export class ListReconciliationItemsQueryDto extends createZodDto(
  ListReconciliationItemsQuerySchema,
) {}
