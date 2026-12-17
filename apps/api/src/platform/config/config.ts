import { writeSync } from 'node:fs';
import * as z from 'zod';

// Every environment variable the API reads is declared here, once. Each one
// must also be listed in /.env.example and in /turbo.json (apps/api/AGENTS.md).
/**
 * Hosts that may receive spans over plain http in production: loopback (an
 * ECS sidecar shares the task's network namespace, so it is reached on
 * localhost) and the Compose/ECS sidecar named `otel-collector`.
 */
export const OTLP_PLAINTEXT_HOSTS: readonly string[] = [
  'localhost',
  '127.0.0.1',
  '[::1]',
  'otel-collector',
];

const baseSchema = z.object({
  // Required: picks safe behaviour (JSON logs in production, readable logs in
  // development). There is no default, so a forgotten setting stops startup.
  NODE_ENV: z.enum(['development', 'test', 'production']),
  // Local default is the loopback address; containers set 0.0.0.0.
  HOST: z.union([z.ipv4(), z.ipv6(), z.hostname()]).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // OpenTelemetry: standard variable names, read only through this schema.
  OTEL_SERVICE_NAME: z.string().min(1).default('ivu-api'),
  // 'none' turns tracing off (the local default); 'otlp' sends spans to a
  // collector; 'console' prints them (debugging only).
  OTEL_TRACES_EXPORTER: z.enum(['none', 'otlp', 'console']).default('none'),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z
    .url({ protocol: /^https?$/ })
    .default('http://localhost:4318/v1/traces'),
});

export const configSchema = baseSchema.superRefine((config, ctx) => {
  // Spans can hold route names, IDs and error messages: encrypt them in
  // transit outside the task (security review, 2026-12-17).
  const endpoint = URL.parse(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
  if (
    endpoint !== null &&
    config.NODE_ENV === 'production' &&
    endpoint.protocol === 'http:' &&
    !OTLP_PLAINTEXT_HOSTS.includes(endpoint.hostname)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'],
      message: `must use https in production unless the host is one of: ${OTLP_PLAINTEXT_HOSTS.join(', ')}`,
    });
  }
});

export type AppConfig = Readonly<z.infer<typeof configSchema>>;

/**
 * Thrown when the environment is invalid. The message names each bad variable
 * and the rule it broke, never the value: a value may be a secret.
 */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';

  constructor(
    readonly variables: readonly string[],
    detail: string,
  ) {
    super(`Invalid configuration, startup stopped:\n${detail}`);
  }
}

export function parseConfig(env: Readonly<Record<string, string | undefined>>): AppConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    // Build the message only from the variable name and Zod's message. Zod
    // messages describe the expected type or options, not the input value.
    const problems = result.error.issues
      .map((issue) => ({ name: issue.path.map(String).join('.'), message: issue.message }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const variables = [...new Set(problems.map((problem) => problem.name))];
    const detail = problems
      .map((problem) => `  - ${problem.name}: ${describe(problem.message, env[problem.name])}`)
      .join('\n');
    throw new ConfigError(variables, detail);
  }
  return Object.freeze(result.data);
}

function describe(message: string, value: string | undefined): string {
  return value === undefined ? `missing (${message})` : message;
}

let loaded: AppConfig | undefined;

/**
 * Parses process.env once and returns the same object afterwards. The tracing
 * preload and main.ts share it, because both run in one module graph.
 */
export function loadConfig(): AppConfig {
  loaded ??= parseConfig(process.env);
  return loaded;
}

/**
 * Fail fast: prints a ConfigError and ends the process with exit code 1.
 * The write is synchronous so the message is never lost on exit. Any other
 * error is re-thrown unchanged.
 */
export function exitOnConfigError(
  error: unknown,
  write: (text: string) => unknown = (text) => writeSync(2, text),
): never {
  if (!(error instanceof ConfigError)) throw error;
  write(`${error.message}\n`);
  process.exit(1);
}
