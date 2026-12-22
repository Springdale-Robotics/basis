import 'dotenv/config';
import { defineConfig } from 'vitest/config';
import { testTargets } from './test/test-env';

// Local runs use their own database and Redis database, never the dev ones
// (see test/test-env.ts). Set here, before any test file loads the app's
// config, so `dotenv/config` there (which never overrides) keeps these.
const targets = testTargets(process.env);
if (targets) {
  process.env.DATABASE_URL = targets.databaseUrl;
  process.env.REDIS_URL = targets.redisUrl;
}

export default defineConfig({
  test: {
    // argon2 password verification takes ~1-3 seconds per call in dev. Each
    // CalDAV request authenticates via Basic auth, so per-test budgets need
    // to be generous.
    testTimeout: 60000,
    hookTimeout: 60000,
    // argon2 is CPU-bound; parallel test files contend and timeout. Run
    // CalDAV tests sequentially.
    fileParallelism: false,
    globalSetup: ['./test/global-setup.ts'],
    env: targets ? { DATABASE_URL: targets.databaseUrl, REDIS_URL: targets.redisUrl } : {},
  },
});
