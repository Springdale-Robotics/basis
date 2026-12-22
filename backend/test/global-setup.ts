/**
 * Prepares the local test database before the suite runs: creates it if it
 * is missing, applies the migrations, and empties the test Redis database so
 * queue tests don't see jobs left over from an earlier run.
 *
 * Refuses anything that isn't a `_test` database, so a mistake in the
 * environment can never point the suite at real data. In CI (where
 * vitest.config.ts keeps the job's own services), it does nothing; CI applies
 * migrations itself.
 */
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import Redis from 'ioredis';
import { databaseName } from './test-env';

export default async function setup(): Promise<void> {
  if (process.env.CI) return;
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) return; // no database configured: nothing to prepare

  const name = databaseName(databaseUrl);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to run tests against "${name}": the test database's name must end in _test.`);
  }

  const admin = new URL(databaseUrl);
  admin.pathname = '/postgres';
  const adminSql = postgres(admin.toString(), { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    const [row] = await adminSql`select 1 as found from pg_database where datname = ${name}`;
    if (!row) await adminSql.unsafe(`create database "${name.replace(/"/g, '""')}"`);
  } catch (err) {
    // Unit tests don't need Postgres, so don't block them; tests that do will fail on their own.
    if (isUnreachable(err)) {
      console.warn(`Postgres isn't reachable (${(err as { code?: string }).code}); skipping test database setup. Start it with ./dev.sh start backend.`);
      return;
    }
    throw err;
  } finally {
    await adminSql.end();
  }

  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  try {
    await migrate(drizzle(sql), { migrationsFolder: './drizzle' });
  } finally {
    await sql.end();
  }

  const redis = new Redis(process.env.REDIS_URL!, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
  try {
    await redis.connect();
    await redis.flushdb();
  } catch (err) {
    console.warn(`Couldn't empty the test Redis database (${(err as Error).message}); queue tests may see old jobs.`);
  } finally {
    redis.disconnect();
  }
}

function isUnreachable(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'CONNECT_TIMEOUT' || code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH';
}
