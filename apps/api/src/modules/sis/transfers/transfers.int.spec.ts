import { TenantTransferSchema } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID, withTransactionContext } from '../../../platform/index.js';
import { registerFakePerson, fakeEmail } from '../../../platform/db/testing/identity-fixtures.js';
import {
  addCourseEnrollment,
  approveEnrollmentOverride,
  countCurrentEnrollments,
} from '../course-registration/application/course-registration.js';
import { publishTransferNotices, TRANSFER_NOTICE_EVENT } from './application/transfer-notices.js';
import { approveTransfer } from './application/approve-transfer.js';
import { readOwnTransfers, readStudentTransfers } from './application/read-transfers.js';
import { requestTransfer } from './application/request-transfer.js';
import { readTenantTransfers } from './application/read-transfers.js';
import {
  ADD,
  APPROVE,
  DAY,
  OVERRIDE,
  REQUEST,
  problemOf,
  setUpTransferWorld,
  type Student,
  type TransferWorld,
} from './testing/transfer-world.js';

// Student transfers against the migrated database (Milestone 1 task 30
// "Done when"; OPS-06, FMS-08, REG-06; owner decision 2026-12-19; Q-20;
// migrations 20261231600000 to 20261231600400): the transfer keeps
// completed courses without a duplicate enrollment; the old franchise
// loses academic access when its link closes; the sending franchise cannot
// block the transfer; a franchise never learns the other franchise; the
// student is told.

describe('student transfers (M1-30, OPS-06)', () => {
  let w: TransferWorld;

  beforeAll(async () => {
    w = await setUpTransferWorld('scratch_transfers');
  }, 240_000);

  afterAll(async () => {
    await w.close();
  });

  describe('a transfer from request to completion (Done when)', () => {
    let student: Student;
    let transferId: string;
    let firstCourseEnrollment: string;

    beforeAll(async () => {
      // A registered (fake) person, so the student person links can follow.
      const person = await registerFakePerson(w.api, w.keyStore, fakeEmail('transfer-student'));
      student = await w.newStudent(w.franchiseA, person.personId);
      const body = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: w.offerings.ex101!,
      };
      const added = await addCourseEnrollment(
        w.api.writer,
        await w.writeOf(w.registrar, ADD, body),
        student.studentId,
        body,
      );
      firstCourseEnrollment = added.value.courseEnrollments[0]!.id;
    });

    it('records the request once per key, with the comment deadline of the setting', async () => {
      const body = { programEnrollmentId: student.programEnrollmentId, toTenantId: w.franchiseB };
      const write = await w.writeOf(w.registrar, REQUEST, body);
      const requested = await requestTransfer(w.api.writer, write, body);
      transferId = requested.value.id;
      expect(requested.value).toMatchObject({
        studentId: student.studentId,
        fromTenantId: w.franchiseA,
        toTenantId: w.franchiseB,
        status: 'requested',
        senderCommentCode: null,
        effectiveAt: null,
      });
      // 10 working days (Q-20): 12 to 14 calendar days ahead.
      const days = (Date.parse(requested.value.commentDeadline) - Date.now()) / DAY;
      expect(days).toBeGreaterThan(11.9);
      expect(days).toBeLessThan(14.1);
      const replay = await requestTransfer(w.api.writer, write, body);
      expect(replay.outcome.replayed).toBe(true);
      expect(replay.value.id).toBe(transferId);
      // One live transfer per program enrollment.
      expect(await problemOf(w.request(student, w.franchiseC))).toEqual({
        status: 409,
        code: 'sis.transfer_exists',
      });
    });

    it('shows each franchise its side only, never the other franchise', async () => {
      const incoming = await readTenantTransfers(
        w.api.reader,
        await w.writeOf(w.adminB, 'GET'),
        w.franchiseB,
      );
      expect(incoming.items).toHaveLength(1);
      expect(incoming.items[0]).toMatchObject({ id: transferId, direction: 'incoming' });
      const outgoing = await readTenantTransfers(
        w.api.reader,
        await w.writeOf(w.adminA, 'GET'),
        w.franchiseA,
      );
      expect(outgoing.items[0]).toMatchObject({ id: transferId, direction: 'outgoing' });
      for (const item of [...incoming.items, ...outgoing.items]) {
        expect(Object.keys(item)).not.toContain('fromTenantId');
        expect(Object.keys(item)).not.toContain('toTenantId');
        expect(TenantTransferSchema.safeParse(item).success).toBe(true);
      }
      // An unrelated franchise sees nothing and cannot answer it.
      const other = await readTenantTransfers(
        w.api.reader,
        await w.writeOf(w.adminC, 'GET'),
        w.franchiseC,
      );
      expect(other.items).toEqual([]);
      expect(await problemOf(w.accept(transferId, w.franchiseC, w.adminC))).toEqual({
        status: 404,
        code: undefined,
      });
      // The sending franchise cannot accept (or refuse) for the receiving one.
      expect(await problemOf(w.accept(transferId, w.franchiseA, w.adminA))).toEqual({
        status: 404,
        code: undefined,
      });
      // No franchise reads the transfer table itself (no app_api grant).
      const denied = await withTransactionContext(
        w.api.reader,
        { tenantIds: [w.franchiseB], personId: w.adminB.personId, scopeAll: false },
        (tx) => tx.execute<{ id: string }>(sql`SELECT id::text FROM sis.transfers`),
      ).then(
        () => 'read',
        (error: Error) => error.message,
      );
      expect(denied).not.toBe('read');
    });

    it('needs the receiving franchise to accept and the sender to comment or time out', async () => {
      expect(await problemOf(w.approve(transferId))).toEqual({
        status: 409,
        code: 'sis.transfer_not_accepted',
      });
      const accepted = await w.accept(transferId, w.franchiseB, w.adminB);
      expect(accepted.value.status).toBe('accepted');
      expect(await problemOf(w.approve(transferId))).toEqual({
        status: 409,
        code: 'sis.transfer_comment_window_open',
      });
      const commented = await w.comment(transferId, w.franchiseA, w.adminA);
      expect(commented.value.senderCommentCode).toBe('outstanding_coursework');
      // The receiving franchise never reads the sender's comment.
      const incoming = await readTenantTransfers(
        w.api.reader,
        await w.writeOf(w.adminB, 'GET'),
        w.franchiseB,
      );
      expect(incoming.items[0]!.senderCommentCode).toBeNull();
      expect(await problemOf(w.comment(transferId, w.franchiseA, w.adminA))).toEqual({
        status: 409,
        code: 'sis.transfer_comment_exists',
      });
    });

    it('takes a second registrar for HQ approval (four eyes)', async () => {
      expect(await problemOf(w.approve(transferId, w.registrar))).toEqual({
        status: 403,
        code: 'sis.transfer_self_approval',
      });
      // A franchise admin holds no HQ code.
      expect(await problemOf(w.approve(transferId, w.adminB))).toEqual({
        status: 403,
        code: 'sis.permission_denied',
      });
    });

    it('completes: links move, no academic row changes, the old franchise loses access', async () => {
      expect(
        await w.franchiseReadsEnrollment(w.adminA, w.franchiseA, student.programEnrollmentId),
      ).toBe(1);
      expect(
        await w.franchiseReadsEnrollment(w.adminB, w.franchiseB, student.programEnrollmentId),
      ).toBe(0);
      const counted = ['sis.program_enrollments', 'sis.course_enrollments'];
      const [before] = await w.ownerRead(
        counted,
        `SELECT (SELECT count(*) FROM sis.program_enrollments WHERE student_id = $1)::int AS programs,
                (SELECT count(*) FROM sis.course_enrollments WHERE student_id = $1)::int AS courses`,
        [student.studentId],
      );
      expect(before).toEqual({ programs: 1, courses: 1 });
      const countA = await countCurrentEnrollments(w.worker.writerPool, w.franchiseA);
      const countB = await countCurrentEnrollments(w.worker.writerPool, w.franchiseB);
      const approved = await w.approve(transferId);
      // The teach-out funding re-check counts by the serving tenant.
      expect(await countCurrentEnrollments(w.worker.writerPool, w.franchiseA)).toBe(countA - 1);
      expect(await countCurrentEnrollments(w.worker.writerPool, w.franchiseB)).toBe(countB + 1);
      expect(approved.value).toMatchObject({ status: 'completed', toTenantId: w.franchiseB });
      expect(approved.value.effectiveAt).not.toBeNull();

      const links = await w.ownerRead(
        ['sis.student_tenant_links'],
        `SELECT tenant_id::text, reason, source_type, valid_to IS NULL AS open
           FROM sis.student_tenant_links WHERE student_id = $1 ORDER BY valid_from, id`,
        [student.studentId],
      );
      expect(links).toEqual([
        {
          tenant_id: w.franchiseA,
          reason: 'delivering',
          source_type: 'program_enrollment',
          open: false,
        },
        { tenant_id: w.franchiseB, reason: 'successor', source_type: 'transfer', open: true },
      ]);
      // The student's person link to the receiving franchise follows (D9).
      const personLinks = await w.ownerRead<{ tenant_id: string }>(
        ['core.person_tenant_links'],
        `SELECT tenant_id::text FROM core.person_tenant_links
          WHERE person_id = $1 AND reason = 'student' AND valid_to IS NULL`,
        [student.studentId],
      );
      expect(personLinks.map((row) => row.tenant_id)).toContain(w.franchiseB);
      // The completed course enrollment, the program enrollment and its
      // recruiting tenant stay; no duplicate row appears (OPS-06, D4).
      const [after] = await w.ownerRead(
        counted,
        `SELECT (SELECT count(*) FROM sis.program_enrollments WHERE student_id = $1)::int AS programs,
                (SELECT count(*) FROM sis.course_enrollments WHERE student_id = $1)::int AS courses,
                (SELECT enrolled_via_tenant_id::text FROM sis.program_enrollments WHERE id = $2) AS via,
                (SELECT delivering_tenant_id::text FROM sis.course_enrollments WHERE id = $3) AS delivering`,
        [student.studentId, student.programEnrollmentId, firstCourseEnrollment],
      );
      expect(after).toEqual({
        ...before,
        via: w.franchiseA,
        delivering: w.franchiseA,
      });
    });

    it('takes the old franchise off the record; later courses go to the new one', async () => {
      // The old franchise loses academic access (DM-6).
      expect(
        await w.franchiseReadsEnrollment(w.adminA, w.franchiseA, student.programEnrollmentId),
      ).toBe(0);
      // The receiving franchise never reads the program enrollment row: it
      // names the recruiting franchise (security review); it reads the
      // transfer through its own list and the courses it delivers.
      expect(
        await w.franchiseReadsEnrollment(w.adminB, w.franchiseB, student.programEnrollmentId),
      ).toBe(0);
    });

    it('delivers a course added after the transfer by the receiving franchise', async () => {
      const overrideBody = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: w.offerings.ex102!,
        kind: 'requisites' as const,
        reasonCode: 'prior_learning_evidenced' as const,
      };
      await approveEnrollmentOverride(
        w.api.writer,
        await w.writeOf(w.registrar, OVERRIDE, overrideBody),
        student.studentId,
        overrideBody,
      );
      const body = {
        programEnrollmentId: student.programEnrollmentId,
        courseOfferingId: w.offerings.ex102!,
      };
      const added = await addCourseEnrollment(
        w.api.writer,
        await w.writeOf(w.registrar, ADD, body),
        student.studentId,
        body,
      );
      const later = added.value.courseEnrollments.find((row) => row.id !== firstCourseEnrollment)!;
      const delivering = await w.ownerRead<{ tenant: string }>(
        ['sis.course_enrollments'],
        'SELECT delivering_tenant_id::text AS tenant FROM sis.course_enrollments WHERE id = $1',
        [later.id],
      );
      expect(delivering[0]!.tenant).toBe(w.franchiseB);
      // A second approval (a new key) is refused by the transfer's state.
      const write = await w.writeOf(w.registrar2, APPROVE);
      expect(await problemOf(approveTransfer(w.api.writer, write, transferId))).toEqual({
        status: 409,
        code: 'sis.transfer_not_accepted',
      });
    });

    it('keeps an append-only timeline and audit trail with codes only', async () => {
      const events = await w.ownerRead<{ event: string }>(
        ['sis.transfer_events'],
        'SELECT event FROM sis.transfer_events WHERE transfer_id = $1 ORDER BY created_at, id',
        [transferId],
      );
      expect(events.map((row) => row.event)).toEqual([
        'requested',
        'accepted',
        'commented',
        'approved',
        'completed',
      ]);
      const audit = await w.ownerRead<{ action: string; tenant_id: string }>(
        ['audit.events'],
        `SELECT action, tenant_id::text FROM audit.events
          WHERE target_type = 'sis.transfer' AND target_id = $1 ORDER BY occurred_at, id`,
        [transferId],
      );
      expect(audit.map((row) => row.action)).toEqual([
        'sis.transfer.requested',
        'sis.transfer.accepted',
        'sis.transfer.commented',
        'sis.transfer.approved',
        'sis.transfer.completed',
      ]);
      expect(new Set(audit.map((row) => row.tenant_id))).toEqual(new Set([HQ_TENANT_ID]));
      const failure = await w
        .asMigrator(async (client) => {
          await client.query('ALTER TABLE sis.transfer_events NO FORCE ROW LEVEL SECURITY');
          await client.query(
            `UPDATE sis.transfer_events SET event = 'rejected' WHERE transfer_id = $1`,
            [transferId],
          );
          return 'updated';
        })
        .catch((error: Error) => error.message);
      expect(failure).not.toBe('updated');
    });

    it('tells the student once and lets them read their own transfers', async () => {
      await publishTransferNotices(w.worker.writer);
      await publishTransferNotices(w.worker.writer);
      const outbox = await w.ownerRead(
        ['core.outbox'],
        `SELECT tenant_id::text FROM core.outbox WHERE event_type = $1`,
        [TRANSFER_NOTICE_EVENT],
      );
      expect(outbox).toEqual([{ tenant_id: w.franchiseB }]);
      const own = await readOwnTransfers(w.api.reader, student.studentId);
      expect(own.items.map((item) => [item.id, item.status])).toEqual([[transferId, 'completed']]);
      const hq = await readStudentTransfers(
        w.api.reader,
        await w.writeOf(w.registrar, 'GET'),
        student.studentId,
      );
      expect(hq.items).toHaveLength(1);
      // Another student reads none of it.
      const stranger = await w.newStudent(w.franchiseA);
      expect((await readOwnTransfers(w.api.reader, stranger.studentId)).items).toEqual([]);
    });
  });
});
