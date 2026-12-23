import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { problemFor } from './problem-filter.js';

describe('problem details (task 14; M1-24 named fields)', () => {
  it('passes the fields a 4xx exception names, path and code only (CMS-ADM-02)', () => {
    const problem = problemFor(
      new UnprocessableEntityException({
        code: 'admissions.application_incomplete',
        errors: [
          { path: 'formAnswers.birthDate', code: 'missing' },
          { path: 'privacyNotice', code: 'missing' },
        ],
      }),
      'correlation',
    );
    expect(problem).toEqual({
      type: 'about:blank',
      title: 'Unprocessable Entity',
      status: 422,
      code: 'admissions.application_incomplete',
      correlationId: 'correlation',
      errors: [
        { path: 'formAnswers.birthDate', code: 'missing' },
        { path: 'privacyNotice', code: 'missing' },
      ],
    });
  });

  it('drops malformed entries and anything but path and code', () => {
    const problem = problemFor(
      new UnprocessableEntityException({
        code: 'admissions.application_incomplete',
        errors: [
          { path: 'name with spaces', code: 'missing' },
          { path: 'formAnswers.birthDate', code: 'Missing!' },
          { path: 'documents.transcript', code: 'missing', value: 'example' },
          'not an object',
        ],
      }),
      'correlation',
    );
    expect(problem.errors).toEqual([{ path: 'documents.transcript', code: 'missing' }]);
  });

  it('adds no errors when the exception names none', () => {
    expect(problemFor(new NotFoundException(), 'correlation').errors).toBeUndefined();
  });
});
