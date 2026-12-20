import { Module, type DynamicModule } from '@nestjs/common';
import type { DestinationStream } from 'pino';
import type { AppConfig } from './config/config.js';
import { ConfigModule } from './config/config.module.js';
import { LoggingModule } from './logging/logging.module.js';
import { TracingModule } from './tracing/tracing.module.js';

/** Shared technical services every process needs: config, logs, traces. */
@Module({})
export class PlatformModule {
  /**
   * @param options.logDestination optional stream for the log lines (tests
   *   capture them, for example to prove a secret never reaches a log).
   */
  static forRoot(
    config: AppConfig,
    options: { readonly logDestination?: DestinationStream } = {},
  ): DynamicModule {
    return {
      module: PlatformModule,
      imports: [
        ConfigModule.forRoot(config),
        LoggingModule.forRoot(config, options.logDestination),
        TracingModule,
      ],
    };
  }
}
