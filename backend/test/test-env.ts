/**
 * Where local test runs keep their data.
 *
 * The suite writes to the database freely: it clears settings such as the
 * saved AI backend and Claude key, and it fills BullMQ queues. Run against the
 * dev database, it wipes the developer's own settings, and with Claude chosen
 * in dev it can call Claude on the developer's key. Local runs therefore use
 * a database of their own (the dev database's name plus `_test`) and a Redis
 * database number of their own.
 *
 * CI already gives each job throwaway services, so it is left alone.
 * TEST_DATABASE_URL and TEST_REDIS_URL override the derived values.
 */

/** Redis database number for tests; dev uses 0. */
export const TEST_REDIS_DB = 15;

export interface TestEnvInput {
  DATABASE_URL?: string;
  REDIS_URL?: string;
  TEST_DATABASE_URL?: string;
  TEST_REDIS_URL?: string;
  CI?: string;
}

export interface TestTargets {
  databaseUrl: string;
  redisUrl: string;
}

/**
 * The database and Redis a test run should use, or null to leave the
 * environment as it is: in CI, or when no database is configured at all (a
 * fresh checkout), where there is nothing to protect and unit tests still run.
 */
export function testTargets(env: TestEnvInput): TestTargets | null {
  if (env.CI) return null;
  if (!env.DATABASE_URL && !env.TEST_DATABASE_URL) return null;

  let databaseUrl = env.TEST_DATABASE_URL;
  if (!databaseUrl) {
    const url = new URL(env.DATABASE_URL!);
    const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
    if (!name) throw new Error('DATABASE_URL has no database name.');
    url.pathname = '/' + encodeURIComponent(name.endsWith('_test') ? name : `${name}_test`);
    databaseUrl = url.toString();
  }

  let redisUrl = env.TEST_REDIS_URL;
  if (!redisUrl) {
    const url = new URL(env.REDIS_URL ?? 'redis://localhost:6379');
    url.pathname = `/${TEST_REDIS_DB}`;
    redisUrl = url.toString();
  }

  return { databaseUrl, redisUrl };
}

/** The database name in a connection URL. */
export function databaseName(databaseUrl: string): string {
  return decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''));
}
