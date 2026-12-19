import type {
  GrantJobRequest,
  IdentityJobScheduler,
  OffboardingJobRequest,
} from '../identity-jobs/identity-job-scheduler.js';

/** Test fake of the IdentityJobScheduler: records the requested jobs. */
export class InMemoryIdentityJobScheduler implements IdentityJobScheduler {
  readonly jobs: { readonly type: string; readonly request: object }[] = [];

  scheduleMfaEnrolment(request: GrantJobRequest): Promise<void> {
    this.jobs.push({ type: 'mfa_enrolment', request });
    return Promise.resolve();
  }

  scheduleLoginPolicySync(request: GrantJobRequest): Promise<void> {
    this.jobs.push({ type: 'login_policy_sync', request });
    return Promise.resolve();
  }

  scheduleOffboarding(request: OffboardingJobRequest): Promise<void> {
    this.jobs.push({ type: 'offboarding', request });
    return Promise.resolve();
  }
}
