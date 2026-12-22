import type { AppConfig } from '../../../../platform/index.js';
import { PaymentError } from '../domain/payment-error.js';
import { UnconfiguredPaymentProvider, type PaymentProvider } from '../domain/payment-provider.js';
import { FakePaymentProvider } from './fake-payment-provider.js';

/** The settings the payment provider reads. */
export type PaymentProviderConfig = Pick<
  AppConfig,
  'NODE_ENV' | 'PAYMENT_PROVIDER' | 'PAYMENT_WEBHOOK_SECRET' | 'PAYMENT_WEBHOOK_TOLERANCE_SECONDS'
>;

/**
 * The PaymentProvider of this process (CMS-FIN-02; Milestone 1 task 31,
 * Q-7): none until the owner chooses a provider, or the fake, which the
 * config and the fake itself both refuse outside development and test.
 */
export function createPaymentProvider(config: PaymentProviderConfig): PaymentProvider {
  switch (config.PAYMENT_PROVIDER) {
    case 'none':
      return new UnconfiguredPaymentProvider();
    case 'fake':
      // The config refuses a provider without its secret; checked again here.
      if (config.PAYMENT_WEBHOOK_SECRET === undefined) {
        throw new PaymentError('finance.payments_not_configured');
      }
      return new FakePaymentProvider({
        nodeEnv: config.NODE_ENV,
        webhookSecret: config.PAYMENT_WEBHOOK_SECRET,
        toleranceSeconds: config.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
      });
  }
}
