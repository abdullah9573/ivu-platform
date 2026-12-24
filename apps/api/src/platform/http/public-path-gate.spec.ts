import { ForbiddenException } from '@nestjs/common';
import { assertPublicPathOpen } from './public-path-gate.js';

// The public path gate (Milestone 1 tasks 2 and 33).

describe('assertPublicPathOpen', () => {
  it('lets an open path through and refuses a closed one with its code', () => {
    expect(() => assertPublicPathOpen(true, 'admissions.inquiries_closed')).not.toThrow();
    try {
      assertPublicPathOpen(false, 'admissions.inquiries_closed');
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toEqual({
        code: 'admissions.inquiries_closed',
      });
    }
  });
});
