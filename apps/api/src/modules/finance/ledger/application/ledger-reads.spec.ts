import { ServiceUnavailableException } from '@nestjs/common';
import { ledgerReadFailure } from './ledger-reads.js';

// Ledger read failures (Milestone 1 task 17 review S2): a read cut off by
// its statement timeout answers 503, as the routes document.

describe('ledger read failures', () => {
  it('turns a statement timeout (57014) into 503 finance.read_timeout without the database message', () => {
    const timeout = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const mapped = ledgerReadFailure(new Error('query failed', { cause: timeout }));

    expect(mapped).toBeInstanceOf(ServiceUnavailableException);
    expect((mapped as ServiceUnavailableException).getStatus()).toBe(503);
    expect((mapped as ServiceUnavailableException).getResponse()).toEqual({
      code: 'finance.read_timeout',
    });
  });

  it('leaves every other error unchanged', () => {
    const other = Object.assign(new Error('permission denied'), { code: '42501' });
    expect(ledgerReadFailure(other)).toBe(other);
  });
});
