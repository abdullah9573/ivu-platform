import type { AppConfig } from '../../../../platform/index.js';
import type { StatementParser } from '../domain/statement-parser.js';
import { FakeStatementParser } from './fake-statement-parser.js';

/** The settings the statement parser reads. */
export type StatementParserConfig = Pick<AppConfig, 'NODE_ENV' | 'PAYMENT_PROVIDER'>;

/**
 * The StatementParser of this process (FINF-05; Milestone 1 task 32, Q-7):
 * the one of the configured payment provider. None until the owner chooses a
 * provider; the fake's parser, which refuses to be built outside development
 * and test, for the fake provider.
 */
export function createStatementParser(config: StatementParserConfig): StatementParser | undefined {
  switch (config.PAYMENT_PROVIDER) {
    case 'none':
      return undefined;
    case 'fake':
      return new FakeStatementParser({ nodeEnv: config.NODE_ENV });
  }
}
