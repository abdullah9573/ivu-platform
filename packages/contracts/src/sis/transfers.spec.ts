import {
  CommentOnTransferRequestSchema,
  DeclineTransferRequestSchema,
  RequestTransferRequestSchema,
  TenantTransferSchema,
} from '../index.js';

// Student transfer contracts (Milestone 1 task 30; OPS-06). Fake values only.

describe('student transfer contracts (OPS-06)', () => {
  it('accepts a request and refuses unknown fields', () => {
    const body = {
      programEnrollmentId: '019b2a00-0000-7000-8000-0000000000b1',
      toTenantId: '019b2a00-0000-7000-8000-0000000000c1',
    };
    expect(RequestTransferRequestSchema.safeParse(body).success).toBe(true);
    expect(
      RequestTransferRequestSchema.safeParse({ ...body, fromTenantId: body.toTenantId }).success,
    ).toBe(false);
  });

  it('takes comments and reasons as fixed codes, never free text', () => {
    expect(CommentOnTransferRequestSchema.safeParse({ commentCode: 'no_objection' }).success).toBe(
      true,
    );
    expect(
      CommentOnTransferRequestSchema.safeParse({ commentCode: 'please keep this student' }).success,
    ).toBe(false);
    expect(DeclineTransferRequestSchema.safeParse({ reasonCode: 'no_capacity' }).success).toBe(
      true,
    );
    expect(DeclineTransferRequestSchema.safeParse({ reasonCode: 'refuse' }).success).toBe(false);
  });

  it('never carries the other franchise on a franchise read', () => {
    const shape = Object.keys(TenantTransferSchema.shape);
    expect(shape).not.toContain('fromTenantId');
    expect(shape).not.toContain('toTenantId');
  });
});
