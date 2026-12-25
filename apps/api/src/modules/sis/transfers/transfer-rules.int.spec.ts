import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID, withTransactionContext } from '../../../platform/index.js';
import {
  fakeEmail,
  registerFakePerson,
  type FakePerson,
} from '../../../platform/db/testing/identity-fixtures.js';
import { addCourseEnrollment } from '../course-registration/application/course-registration.js';
import { repairTransferLinks } from './application/transfer-links.js';
import { completeDueTransfers } from './application/transfer-completions.js';
import { readOwnTransfers } from './application/read-transfers.js';
import { rejectTransfer } from './application/reject-transfer.js';
import { declineTransfer } from './application/answer-transfer.js';
import {
  DECLINE,
  ADD,
  DAY,
  REJECT,
  daysFromNow,
  problemOf,
  setUpTransferWorld,
  type TransferWorld,
} from './testing/transfer-world.js';

// The rules around student transfers (Milestone 1 task 30; OPS-06
// "with effective dates", HEF-01; security and domain reviews): future
// effective days completed by the worker after the gate again, refusals,
// separation of duties, declines and rejections.

describe('student transfer rules (M1-30)', () => {
  let w: TransferWorld;

  beforeAll(async () => {
    w = await setUpTransferWorld('scratch_transfer_rules');
  }, 240_000);

  afterAll(async () => {
    await w.close();
  });

  describe('effective dates (OPS-06)', () => {
    it('keeps a future-dated approval until its day, then the worker completes it', async () => {
      const person = await registerFakePerson(w.api, w.keyStore, fakeEmail('future-student'));
      const student = await w.newStudent(w.franchiseA, person.personId);
      const { value } = await w.request(student, w.franchiseC);
      await w.accept(value.id, w.franchiseC, w.adminC);
      await w.comment(value.id, w.franchiseA, w.adminA);
      expect(await problemOf(w.approve(value.id, w.registrar2, daysFromNow(400)))).toEqual({
        status: 422,
        code: 'sis.transfer_effective_invalid',
      });
      const approved = await w.approve(value.id, w.registrar2, daysFromNow(2));
      expect(approved.value).toMatchObject({ status: 'approved', completedAt: null });
      expect(await w.openLinks(student.studentId)).toEqual([w.franchiseA]);
      // Comments close with the approval; a second request stays refused.
      expect(await problemOf(w.comment(value.id, w.franchiseA, w.adminA))).toEqual({
        status: 409,
        code: 'sis.transfer_not_open',
      });
      expect(await problemOf(w.request(student, w.franchiseB))).toEqual({
        status: 409,
        code: 'sis.transfer_exists',
      });
      expect((await completeDueTransfers(w.worker.writer)).completed).toBe(0);
      // The day comes.
      await w.asMigrator(async (client) => {
        await client.query('ALTER TABLE sis.transfers DISABLE TRIGGER guard_change');
        await client.query('ALTER TABLE sis.transfers NO FORCE ROW LEVEL SECURITY');
        await client.query(`UPDATE sis.transfers SET effective_at = approved_at WHERE id = $1`, [
          value.id,
        ]);
        await client.query('ALTER TABLE sis.transfers FORCE ROW LEVEL SECURITY');
        await client.query('ALTER TABLE sis.transfers ENABLE TRIGGER guard_change');
      });
      expect((await completeDueTransfers(w.worker.writer)).completed).toBeGreaterThanOrEqual(1);
      expect(await w.openLinks(student.studentId)).toEqual([w.franchiseC]);
      // The person links follow at once, so the notice's email can go.
      const personLinks = await w.ownerRead<{ tenant_id: string }>(
        ['core.person_tenant_links'],
        `SELECT tenant_id::text FROM core.person_tenant_links
          WHERE person_id = $1 AND reason = 'student' AND valid_to IS NULL`,
        [student.studentId],
      );
      expect(personLinks.map((row) => row.tenant_id)).toContain(w.franchiseC);
      const [done] = (await readOwnTransfers(w.api.reader, student.studentId)).items;
      expect(done).toMatchObject({ id: value.id, status: 'completed' });
      expect(done!.completedAt).not.toBeNull();
      const events = await w.ownerRead<{ event: string; actor: string | null }>(
        ['sis.transfer_events'],
        `SELECT event, actor_id::text AS actor FROM sis.transfer_events
          WHERE transfer_id = $1 ORDER BY created_at, id`,
        [value.id],
      );
      expect(events.at(-1)).toEqual({ event: 'completed', actor: null });
    });

    it('runs the gate again on the day: a franchise suspended since stays out', async () => {
      const franchiseD = await w.newFranchise();
      const adminD = await w.franchiseAdmin(franchiseD, 'admin-d');
      const student = await w.newStudent(w.franchiseA);
      const { value } = await w.request(student, franchiseD);
      await w.accept(value.id, franchiseD, adminD);
      await w.comment(value.id, w.franchiseA, w.adminA);
      await w.approve(value.id, w.registrar2, daysFromNow(2));
      await w.setStatus(franchiseD, 'active', 'suspended');
      await w.asMigrator(async (client) => {
        await client.query('ALTER TABLE sis.transfers DISABLE TRIGGER guard_change');
        await client.query('ALTER TABLE sis.transfers NO FORCE ROW LEVEL SECURITY');
        await client.query(`UPDATE sis.transfers SET effective_at = approved_at WHERE id = $1`, [
          value.id,
        ]);
        await client.query('ALTER TABLE sis.transfers FORCE ROW LEVEL SECURITY');
        await client.query('ALTER TABLE sis.transfers ENABLE TRIGGER guard_change');
      });
      // Two days on, the refused transfer is overdue (the ops alert).
      const run = await completeDueTransfers(w.worker.writer, () => new Date(Date.now() + 2 * DAY));
      expect(run.overdue).toBeGreaterThanOrEqual(1);
      // Checked again only a day later: no audit flood of gate refusals.
      const again = await completeDueTransfers(
        w.worker.writer,
        () => new Date(Date.now() + 2 * DAY),
      );
      expect(again).toEqual({ completed: 0, refused: 0, overdue: 0 });
      expect(await w.openLinks(student.studentId)).toEqual([w.franchiseA]);
      const [still] = (await readOwnTransfers(w.api.reader, student.studentId)).items;
      expect(still!.status).toBe('approved');
    });

    it('refuses a request when the serving franchise holds no link', async () => {
      const student = await w.newStudent(w.franchiseA, randomUUID(), false);
      expect(await problemOf(w.request(student, w.franchiseB))).toEqual({
        status: 409,
        code: 'sis.transfer_source_not_serving',
      });
    });

    it('keeps the transfer rows away from direct student reads', async () => {
      const student = await w.newStudent(w.franchiseA);
      await w.request(student, w.franchiseB);
      const failure = await withTransactionContext(
        w.api.reader,
        { tenantIds: [], personId: student.studentId, scopeAll: false },
        (tx) => tx.execute(sql`SELECT requested_by FROM sis.transfers`),
      ).then(
        () => 'read',
        (error: Error) => error.message,
      );
      expect(failure).not.toBe('read');
    });
  });

  describe('separation of duties (security review)', () => {
    let dual: FakePerson;

    beforeAll(async () => {
      // A registrar who is also franchise C's admin.
      dual = await w.hqHolder('registrar');
      await w.franchiseAdmin(w.franchiseC, 'dual', dual);
    });

    it('never lets the requester answer, nor the acceptor approve', async () => {
      const student = await w.newStudent(w.franchiseA);
      const { value } = await w.request(student, w.franchiseC, dual);
      expect(await problemOf(w.accept(value.id, w.franchiseC, dual))).toEqual({
        status: 403,
        code: 'sis.transfer_self_approval',
      });
      await w.accept(value.id, w.franchiseC, w.adminC);
      expect(await problemOf(w.approve(value.id, dual))).toEqual({
        status: 403,
        code: 'sis.transfer_self_approval',
      });
      await rejectTransfer(
        w.api.writer,
        await w.writeOf(w.registrar2, REJECT, { reasonCode: 'other_reason' }),
        value.id,
        'other_reason',
      );

      const other = await w.newStudent(w.franchiseA);
      const second = await w.request(other, w.franchiseC);
      await w.accept(second.value.id, w.franchiseC, dual);
      expect(await problemOf(w.approve(second.value.id, dual))).toEqual({
        status: 403,
        code: 'sis.transfer_self_approval',
      });
      await w.comment(second.value.id, w.franchiseA, w.adminA);
      expect((await w.approve(second.value.id)).value.status).toBe('completed');
    });

    it('never lets the sending franchise commenter approve', async () => {
      const student = await w.newStudent(w.franchiseC);
      const { value } = await w.request(student, w.franchiseB);
      await w.accept(value.id, w.franchiseB, w.adminB);
      await w.comment(value.id, w.franchiseC, dual);
      expect(await problemOf(w.approve(value.id, dual))).toEqual({
        status: 403,
        code: 'sis.transfer_self_approval',
      });
      expect((await w.approve(value.id)).value.status).toBe('completed');
    });

    it('backs the separation with constraints on the row', async () => {
      const student = await w.newStudent(w.franchiseA);
      const { value } = await w.request(student, w.franchiseC);
      const failure = await w
        .asMigrator(async (client) => {
          await client.query('ALTER TABLE sis.transfers NO FORCE ROW LEVEL SECURITY');
          await client.query(
            `UPDATE sis.transfers SET status = 'accepted', accepted_by = requested_by,
                                    accepted_at = now() WHERE id = $1`,
            [value.id],
          );
          return 'updated';
        })
        .catch((error: Error) => error.message);
      expect(failure).toMatch(/transfers_acceptor_not_requester/);
      const commenter = await w
        .asMigrator(async (client) => {
          await client.query('ALTER TABLE sis.transfers NO FORCE ROW LEVEL SECURITY');
          await client.query(
            `UPDATE sis.transfers SET sender_comment_code = 'no_objection',
                                    sender_commented_by = requested_by,
                                    sender_commented_at = now() WHERE id = $1`,
            [value.id],
          );
          return 'updated';
        })
        .catch((error: Error) => error.message);
      expect(commenter).toMatch(/transfers_commenter_not_party/);
    });

    it('never lets the requester or the acceptor comment for the sender', async () => {
      const student = await w.newStudent(w.franchiseC);
      const { value } = await w.request(student, w.franchiseB, dual);
      expect(await problemOf(w.comment(value.id, w.franchiseC, dual))).toEqual({
        status: 403,
        code: 'sis.transfer_self_approval',
      });
      await w.accept(value.id, w.franchiseB, w.adminB);
      await w.comment(value.id, w.franchiseC, w.adminC);
      expect((await w.approve(value.id)).value.status).toBe('completed');
    });
  });

  describe('declines, rejections and refusals', () => {
    it('lets the receiving franchise decline, after which a new request may be made', async () => {
      const student = await w.newStudent(w.franchiseA);
      const { value } = await w.request(student, w.franchiseC);
      const body = { reasonCode: 'no_capacity' as const };
      const declined = await declineTransfer(
        w.api.writer,
        await w.writeOf(w.adminC, DECLINE, body),
        w.franchiseC,
        value.id,
        body.reasonCode,
      );
      expect(declined.value.status).toBe('declined');
      expect(await problemOf(w.approve(value.id))).toEqual({
        status: 409,
        code: 'sis.transfer_not_accepted',
      });
      const again = await w.request(student, w.franchiseB);
      expect(again.value.status).toBe('requested');
      const reject = { reasonCode: 'student_withdrew_request' as const };
      const rejected = await rejectTransfer(
        w.api.writer,
        await w.writeOf(w.registrar2, REJECT, reject),
        again.value.id,
        reject.reasonCode,
      );
      expect(rejected.value).toMatchObject({
        status: 'rejected',
        decisionReasonCode: 'student_withdrew_request',
      });
      expect(await problemOf(w.accept(again.value.id, w.franchiseB, w.adminB))).toEqual({
        status: 409,
        code: 'sis.transfer_not_open',
      });
    });

    it('runs the enrollment gate for the receiving franchise and refuses bad targets', async () => {
      const student = await w.newStudent(w.franchiseA);
      expect(await problemOf(w.request(student, randomUUID()))).toEqual({
        status: 409,
        code: 'core.tenant_not_found',
      });
      expect(await problemOf(w.request(student, w.franchiseA))).toEqual({
        status: 422,
        code: 'sis.transfer_target_invalid',
      });
      // A franchise admin cannot request a transfer.
      expect(await problemOf(w.request(student, w.franchiseB, w.adminA))).toEqual({
        status: 403,
        code: 'sis.permission_denied',
      });
    });

    it('never lets a registrar transfer their own record', async () => {
      const own = await w.newStudent(w.franchiseA, w.registrar2.personId);
      expect(await problemOf(w.request(own, w.franchiseB, w.registrar2))).toEqual({
        status: 403,
        code: 'sis.self_approval',
      });
    });

    it('keeps the comment limit as a versioned setting of 10 working days', async () => {
      const { rows } = await withTransactionContext(
        w.api.reader,
        { tenantIds: [HQ_TENANT_ID], personId: w.registrar.personId, scopeAll: false },
        (tx) =>
          tx.execute<{ comment_working_days: number }>(
            sql`SELECT comment_working_days FROM sis.transfer_settings ORDER BY effective_from`,
          ),
      );
      expect(rows).toEqual([{ comment_working_days: 10 }]);
    });
  });

  describe('the sending franchise cannot block the transfer (Done when)', () => {
    it('lets HQ approve once the comment window has closed without a comment', async () => {
      const student = await w.newStudent(w.franchiseA);
      const { value } = await w.request(student, w.franchiseC);
      await w.accept(value.id, w.franchiseC, w.adminC);
      expect(await problemOf(w.approve(value.id))).toEqual({
        status: 409,
        code: 'sis.transfer_comment_window_open',
      });
      await w.closeCommentWindow(value.id);
      expect(await problemOf(w.comment(value.id, w.franchiseA, w.adminA))).toEqual({
        status: 409,
        code: 'sis.transfer_comment_closed',
      });
      const approved = await w.approve(value.id);
      expect(approved.value.status).toBe('completed');
      expect(approved.value.senderCommentCode).toBeNull();
    });

    it('keeps the old franchise while it still serves another program of the student', async () => {
      const student = await w.newStudent(w.franchiseA);
      // A second program through the same franchise shares its one link.
      const second = await w.newStudent(w.franchiseA, student.studentId, false);
      // A course of the program that moves, delivered by the old franchise.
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
      const courseId = added.value.courseEnrollments[0]!.id;
      expect(await w.franchiseReadsCourse(w.adminA, w.franchiseA, courseId)).toBe(1);
      const { value } = await w.request(student, w.franchiseB);
      await w.accept(value.id, w.franchiseB, w.adminB);
      await w.comment(value.id, w.franchiseA, w.adminA);
      await w.approve(value.id);
      const open = await w.ownerRead<{ tenant_id: string }>(
        ['sis.student_tenant_links'],
        `SELECT tenant_id::text FROM sis.student_tenant_links
          WHERE student_id = $1 AND valid_to IS NULL`,
        [student.studentId],
      );
      expect(open.map((row) => row.tenant_id).sort()).toEqual([w.franchiseA, w.franchiseB].sort());
      // The old franchise reads only the program it still serves.
      expect(
        await w.franchiseReadsEnrollment(w.adminA, w.franchiseA, second.programEnrollmentId),
      ).toBe(1);
      expect(
        await w.franchiseReadsEnrollment(w.adminA, w.franchiseA, student.programEnrollmentId),
      ).toBe(0);
      // Its course rows follow it (security review), and the receiving
      // franchise never reads a course another franchise delivered.
      expect(await w.franchiseReadsCourse(w.adminA, w.franchiseA, courseId)).toBe(0);
      expect(await w.franchiseReadsCourse(w.adminB, w.franchiseB, courseId)).toBe(0);
      // The student still reads their own course.
      const own = await withTransactionContext(
        w.api.reader,
        { tenantIds: [], personId: student.studentId, scopeAll: false },
        (tx) =>
          tx.execute<{ id: string }>(
            sql`SELECT id::text FROM sis.course_enrollments WHERE id = ${courseId}::uuid`,
          ),
      );
      expect(own.rows).toHaveLength(1);

      // The second program ends later: the old franchise keeps its link to
      // the record it delivered (domain review), and the repair leaves it.
      await w.asMigrator(async (client) => {
        await client.query('ALTER TABLE sis.program_enrollments NO FORCE ROW LEVEL SECURITY');
        await client.query(
          `UPDATE sis.program_enrollments SET status = 'withdrawn' WHERE id = $1`,
          [second.programEnrollmentId],
        );
        await client.query('ALTER TABLE sis.program_enrollments FORCE ROW LEVEL SECURITY');
      });
      await repairTransferLinks(w.worker.writerPool);
      expect(await w.openLinks(student.studentId)).toEqual([w.franchiseA, w.franchiseB].sort());
    });

    it('repairs a link of the old franchise that a race left open', async () => {
      const student = await w.newStudent(w.franchiseA);
      const { value } = await w.request(student, w.franchiseB);
      await w.accept(value.id, w.franchiseB, w.adminB);
      await w.comment(value.id, w.franchiseA, w.adminA);
      await w.approve(value.id);
      expect(await w.openLinks(student.studentId)).toEqual([w.franchiseB]);
      // A delivering link to the old franchise written after the move.
      await w.asDefinerOwner('fn_sis_links', (client) =>
        client.query(
          `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
                                                 source_type, source_id)
           VALUES ($1, $2, now(), 'delivering', 'program_enrollment', $3)`,
          [student.studentId, w.franchiseA, student.programEnrollmentId],
        ),
      );
      expect(await repairTransferLinks(w.worker.writerPool)).toBeGreaterThanOrEqual(1);
      expect(await w.openLinks(student.studentId)).toEqual([w.franchiseB]);
    });
  });

  describe('the delivering tenant of later courses (the task 29 follow-up of task 30)', () => {
    it('is HQ once the receiving franchise left and HQ teaches the student out', async () => {
      const student = await w.newStudent(w.franchiseA);
      const { value } = await w.request(student, w.franchiseB);
      await w.accept(value.id, w.franchiseB, w.adminB);
      await w.comment(value.id, w.franchiseA, w.adminA);
      await w.approve(value.id);
      // B exits: its link closes and HQ teaches out (as task 51 does).
      await w.asDefinerOwner('fn_sis_links', async (client) => {
        await client.query(
          `UPDATE sis.student_tenant_links SET valid_to = now()
            WHERE student_id = $1 AND tenant_id = $2 AND valid_to IS NULL`,
          [student.studentId, w.franchiseB],
        );
        await client.query(
          `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
                                                 source_type, source_id)
           VALUES ($1, $2, now(), 'teach_out', 'teach_out_plan', $3)`,
          [student.studentId, HQ_TENANT_ID, randomUUID()],
        );
      });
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
      const delivering = await w.ownerRead<{ tenant: string }>(
        ['sis.course_enrollments'],
        'SELECT delivering_tenant_id::text AS tenant FROM sis.course_enrollments WHERE id = $1',
        [added.value.courseEnrollments[0]!.id],
      );
      expect(delivering[0]!.tenant).toBe(HQ_TENANT_ID);
    });
  });
});
