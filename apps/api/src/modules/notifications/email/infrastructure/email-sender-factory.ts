import type { WorkerConfig } from '../../../../platform/index.js';
import type { EmailSender } from '../domain/email-sender.js';
import { LocalMailSinkSender } from './local-mail-sink-sender.js';
import { SesEmailSender } from './ses-email-sender.js';

/** The worker settings the email sender reads. */
export type EmailSenderConfig = Pick<
  WorkerConfig,
  'NODE_ENV' | 'EMAIL_PROVIDER' | 'EMAIL_LOCAL_SINK_URL' | 'AWS_REGION'
>;

/**
 * The EmailSender of the worker process (Milestone 1 task 7): SES, or the
 * local mail sink, which the config and the sender itself both refuse
 * outside development and test (rule "fakes never reach production").
 */
export function createEmailSender(config: EmailSenderConfig): EmailSender {
  switch (config.EMAIL_PROVIDER) {
    case 'ses':
      return new SesEmailSender({ region: config.AWS_REGION });
    case 'local-sink':
      return new LocalMailSinkSender({
        nodeEnv: config.NODE_ENV,
        baseUrl: config.EMAIL_LOCAL_SINK_URL,
      });
  }
}
