/**
 * Student self-service reads on the real routes (screen plan FE-4; CMS-SIS-01, CMS-FIN-01,
 * CMS-FIN-02, HEF-03). Every path is under `/v1/students/me` or `/v1/me`: the API takes the person
 * from the token, so the viewer is in the signatures for the mock server only. Answers are typed by
 * `@ivu/contracts` and mapped onto the screens' views in `student-adapters.ts`.
 */
import type {
  CheckoutDisclosure,
  OwnEmergencyContact,
  OwnStudentRecord,
  StudentInvoice,
  StudentInvoiceList,
  StudentPaymentList,
  StudentPaymentPlan,
  StudentRegistration,
  UnreadCount,
} from '@ivu/contracts';
import type { Viewer } from './api';
import type * as st from './contracts/student';
import type { PilotHttpHelpers } from './api-pilot';
import {
  disclosureOf,
  holdsOf,
  invoiceDetailOf,
  invoiceOf,
  paymentsOf,
  planOf,
  programsOf,
} from './student-adapters';

type StudentHelpers = Pick<PilotHttpHelpers, 'http' | 'recordId'>;

/** The display name part of GET /v1/me that the profile needs. */
interface MeName {
  displayName: string | null;
}

/** A read of the caller's own data; the viewer is in the signature for the mock server only. */
const own =
  <T>(read: () => Promise<T>): ((viewer: Viewer) => Promise<T>) =>
  () =>
    read();

/** The same for one item of the caller's own data, found by id. */
const ownOf =
  <T>(read: (id: string) => Promise<T>): ((id: string, viewer: Viewer) => Promise<T>) =>
  (id) =>
    read(id);

/** Creates the student self-service reads. */
export function createStudentApi({ http, recordId }: StudentHelpers) {
  return {
    /**
     * The profile: the student number from the own record, the display name from GET /v1/me and
     * the emergency contact from the person's own profile (`/v1/me/emergency-contact`).
     */
    myRecord: own(async (): Promise<st.StudentRecord> => {
      const [record, contact, me] = await Promise.all([
        http<OwnStudentRecord>('/students/me'),
        http<OwnEmergencyContact>('/me/emergency-contact'),
        http<MeName>('/me'),
      ]);
      return {
        studentNumber: record.studentNumber,
        displayName: me.displayName ?? '',
        emergencyContact: contact.emergencyContact,
        rowVersion: contact.rowVersion,
      };
    }),
    /** Sets the emergency contact, with the row version read (a stale one answers 409). */
    saveEmergencyContact: async (
      body: st.EmergencyContactInput,
      _viewer: Viewer,
      key: string,
    ): Promise<OwnEmergencyContact> => {
      const { rowVersion, ...emergencyContact } = body;
      return http<OwnEmergencyContact>('/me/emergency-contact', {
        method: 'PUT',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify({ emergencyContact, rowVersion }),
      });
    },
    /** The student's programme enrollments, from their own record. */
    myPrograms: own(async () => programsOf(await http<OwnStudentRecord>('/students/me'))),
    /** Open holds, from the student's own registration. */
    myHolds: own(async () =>
      holdsOf((await http<StudentRegistration>('/students/me/registration')).holds),
    ),
    /** Issued invoices, without their lines. */
    invoices: own(async () =>
      (await http<StudentInvoiceList>('/students/me/invoices')).items.map(invoiceOf),
    ),
    /** One issued invoice with its lines. */
    invoice: ownOf(async (id) =>
      invoiceDetailOf(await http<StudentInvoice>(`/students/me/invoices/${recordId(id)}`)),
    ),
    /** The plan with the earliest instalment still to pay, or null (`planOf`). */
    myPaymentPlan: own(async () =>
      planOf(await http<StudentPaymentPlan>('/students/me/payment-plan')),
    ),
    /** Payments and refunds, newest first. */
    myPayments: own(async () =>
      paymentsOf(await http<StudentPaymentList>('/students/me/payments')),
    ),
    /** The amount and the award disclosure to show before payment (HEF-03). */
    checkoutDisclosure: ownOf(async (invoiceId) =>
      disclosureOf(
        await http<CheckoutDisclosure>(
          `/students/me/invoices/${recordId(invoiceId)}/checkout-disclosure`,
        ),
      ),
    ),
    /** How many of the person's in-app notifications are unread. */
    unreadCount: own(
      async () => (await http<UnreadCount>('/me/notifications/unread-count')).unreadCount,
    ),
  };
}
