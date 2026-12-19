// Start with: node --import ./dist/platform/tracing/register.js dist/main.js
// (the preload starts tracing before Fastify loads; see package.json scripts).
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import {
  apiAuthzSettings,
  apiCacheSettings,
  apiDatabaseSettings,
  apiHqDatabaseSettings,
  configureApiApp,
  createFastifyAdapter,
  exitOnConfigError,
  isTracingStarted,
  loadConfig,
  type AppConfig,
} from './platform/index.js';

function readConfig(): AppConfig {
  try {
    const config = loadConfig();
    // The database, authorization and cache settings are checked here too,
    // so a missing one stops startup with the same clear message as any
    // other setting.
    apiDatabaseSettings(config);
    apiHqDatabaseSettings(config);
    apiAuthzSettings(config);
    apiCacheSettings(config);
    return config;
  } catch (error) {
    return exitOnConfigError(error);
  }
}

async function bootstrap(): Promise<void> {
  // Fail fast: nothing starts when the configuration is invalid.
  const config = readConfig();

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(config),
    createFastifyAdapter(),
    { bufferLogs: true },
  );
  // /v1 routes, CORS, the error shape, validation and body limits (task 14).
  configureApiApp(app, { corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS ?? [] });
  const logger = app.get(Logger);
  app.useLogger(logger);
  app.enableShutdownHooks();

  if (config.OTEL_TRACES_EXPORTER !== 'none' && !isTracingStarted()) {
    logger.warn(
      'Tracing is configured but not started: run with --import ./dist/platform/tracing/register.js',
      'Bootstrap',
    );
  }

  await app.listen(config.PORT, config.HOST);
  logger.log(`API listening on http://${config.HOST}:${config.PORT}`, 'Bootstrap');
}

await bootstrap();
