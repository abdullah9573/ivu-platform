import { Controller, Get, Header, Inject, Param } from '@nestjs/common';
import {
  CheckoutDisclosureSchema,
  StudentInvoiceListSchema,
  StudentInvoiceParamsSchema,
  StudentInvoiceSchema,
  StudentPaymentListSchema,
  StudentPaymentPlanSchema,
  type CheckoutDisclosure,
  type StudentInvoice,
  type StudentInvoiceList,
  type StudentPaymentList,
  type StudentPaymentPlan,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  CurrentPrincipal,
  SelfPermission,
  type DatabaseClients,
  type Principal,
} from '../../../../platform/index.js';
import { GuardResultMissingError } from '../../shared/application/finance-access.js';
import {
  listOwnInvoices,
  listOwnPayments,
  readCheckoutDisclosure,
  readOwnInvoice,
  readOwnPaymentPlan,
  type FeeReader,
} from '../application/student-fees.js';

// A student's own fee reads (follow-up of Milestone 1 tasks 18 and 31 and
// Milestone 2 task 7; CMS-FIN-01, CMS-FIN-02, HEF-03). Self routes under the
// payer's own rule `finance.self.pay` (the same rule as the checkout, which
// already reads the caller's own invoice; no role-catalog change): they
// read only invoices billed to, and payments made by, the signed-in person.
// Never cached.

/** Path of one of the student's invoices. */
export class StudentFeeInvoiceParamsDto extends createZodDto(StudentInvoiceParamsSchema) {}

function readerOf(principal: Principal | undefined): FeeReader {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  return { personId: principal.personId };
}

/** The signed-in student's own invoices, payment plans and payments. */
@Controller('students/me')
export class StudentFeesController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('invoices')
  @SelfPermission('finance.self.pay')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The caller`s own issued invoices, newest first, with balance and state',
    status: 200,
    response: StudentInvoiceListSchema,
    errors: [403, 503],
  })
  async list(@CurrentPrincipal() principal: Principal | undefined): Promise<StudentInvoiceList> {
    return listOwnInvoices(this.api.reader, readerOf(principal));
  }

  @Get('invoices/:invoiceId')
  @SelfPermission('finance.self.pay')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One of the caller`s own issued invoices with its lines and installments',
    status: 200,
    response: StudentInvoiceSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: StudentFeeInvoiceParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<StudentInvoice> {
    return readOwnInvoice(this.api.reader, readerOf(principal), params.invoiceId);
  }

  @Get('invoices/:invoiceId/checkout-disclosure')
  @SelfPermission('finance.self.pay')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The balance and the award text recorded on the caller`s invoice at issue (HEF-03)',
    status: 200,
    response: CheckoutDisclosureSchema,
    errors: [403, 404, 503],
  })
  async disclosure(
    @Param() params: StudentFeeInvoiceParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<CheckoutDisclosure> {
    return readCheckoutDisclosure(this.api.reader, readerOf(principal), params.invoiceId);
  }

  @Get('payment-plan')
  @SelfPermission('finance.self.pay')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The installment plans of the caller`s open invoices, with each installment`s state',
    status: 200,
    response: StudentPaymentPlanSchema,
    errors: [403, 503],
  })
  async plan(@CurrentPrincipal() principal: Principal | undefined): Promise<StudentPaymentPlan> {
    return readOwnPaymentPlan(this.api.reader, readerOf(principal));
  }

  @Get('payments')
  @SelfPermission('finance.self.pay')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The caller`s own payments and refunds, newest first (a refund is negative)',
    status: 200,
    response: StudentPaymentListSchema,
    errors: [403, 503],
  })
  async payments(
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<StudentPaymentList> {
    return listOwnPayments(this.api.reader, readerOf(principal));
  }
}
