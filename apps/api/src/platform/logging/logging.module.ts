import { Module, type DynamicModule } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import type { AppConfig } from '../config/config.js';
import { buildPinoHttpOptions } from './logger-options.js';

@Module({})
export class LoggingModule {
  /**
   * Structured request and application logs (pino through nestjs-pino).
   * @param destination optional stream for the log lines (tests capture them).
   */
  static forRoot(config: AppConfig, destination?: DestinationStream): DynamicModule {
    const options = buildPinoHttpOptions(config);
    return {
      module: LoggingModule,
      imports: [
        LoggerModule.forRoot({
          // A custom destination cannot be combined with a transport.
          pinoHttp:
            destination === undefined
              ? options
              : [{ ...options, transport: undefined }, destination],
        }),
      ],
      exports: [LoggerModule],
    };
  }
}
