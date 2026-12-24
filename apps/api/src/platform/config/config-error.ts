import type * as z from 'zod';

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

/** Parses `env` with `schema`; throws a ConfigError naming each bad variable. */
export function parseWith<Schema extends z.ZodType>(
  schema: Schema,
  env: Readonly<Record<string, string | undefined>>,
): z.infer<Schema> {
  const result = schema.safeParse(env);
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
  return result.data;
}

function describe(message: string, value: string | undefined): string {
  return value === undefined ? `missing (${message})` : message;
}

/** Throws a ConfigError for the first of `names` that is not an https URL in production. */
export function requireHttpsUrls<T extends { NODE_ENV: string }>(
  config: T,
  names: readonly (keyof T & string)[],
): T {
  if (config.NODE_ENV !== 'production') return config;
  for (const name of names) {
    if (URL.parse(String(config[name]))?.protocol !== 'https:') {
      throw new ConfigError([name], `  - ${name}: must use https in production`);
    }
  }
  return config;
}
