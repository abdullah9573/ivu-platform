import {
  CreateSafeguardingReportRequestSchema,
  DesignateSafeguardingOfficersRequestSchema,
  SafeguardingAssignmentSummarySchema,
  SafeguardingReportReceiptSchema,
} from '../index.js';

// The safeguarding contracts (Milestone 1 task 45; OPS-09; threat model
// API-1): a report has field caps and no free field beyond its text; the
// reporter's receipt and the lead's queue hold IDs and codes only, never
// the content, the officer or the reporter.

const ID = '019b2a00-0000-7000-8000-000000000001';
const OTHER = '019b2a00-0000-7000-8000-000000000002';
const NOW = '2026-12-24T12:00:00.000Z';

describe('safeguarding contracts (Milestone 1 task 45)', () => {
  it('accepts a report with line breaks and refuses an over-long or control-character text', () => {
    expect(
      CreateSafeguardingReportRequestSchema.safeParse({
        priority: 'high',
        description: 'Example concern.\nSecond line.',
      }).success,
    ).toBe(true);
    expect(
      CreateSafeguardingReportRequestSchema.safeParse({
        priority: 'high',
        description: 'x'.repeat(4001),
      }).success,
    ).toBe(false);
    expect(
      CreateSafeguardingReportRequestSchema.safeParse({
        priority: 'high',
        description: 'Example\u0000concern',
      }).success,
    ).toBe(false);
  });

  it('refuses an unknown field, such as a reporter or an assignee chosen by the client', () => {
    for (const extra of [{ reporterPersonId: ID }, { assigneePersonId: ID }, { tenantId: ID }]) {
      expect(
        CreateSafeguardingReportRequestSchema.safeParse({
          priority: 'standard',
          description: 'Example concern.',
          ...extra,
        }).success,
      ).toBe(false);
    }
  });

  it('keeps the receipt and the routing queue free of content and people other than assignees', () => {
    const receipt = { id: ID, tenantId: OTHER, priority: 'high', status: 'open', createdAt: NOW };
    expect(SafeguardingReportReceiptSchema.safeParse(receipt).success).toBe(true);
    expect(
      SafeguardingReportReceiptSchema.safeParse({ ...receipt, assigneePersonId: OTHER }).success,
    ).toBe(false);
    expect(
      SafeguardingAssignmentSummarySchema.safeParse({
        ...receipt,
        assigneePersonIds: [OTHER],
        description: 'Example concern.',
      }).success,
    ).toBe(false);
  });

  it('needs two different people as officer and alternate', () => {
    expect(
      DesignateSafeguardingOfficersRequestSchema.safeParse({
        officerPersonId: ID,
        alternatePersonId: ID,
      }).success,
    ).toBe(false);
    expect(
      DesignateSafeguardingOfficersRequestSchema.safeParse({
        officerPersonId: ID,
        alternatePersonId: OTHER,
      }).success,
    ).toBe(true);
  });
});
