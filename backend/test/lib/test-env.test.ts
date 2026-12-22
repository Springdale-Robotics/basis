import { describe, expect, it } from 'vitest';
import { TEST_REDIS_DB, databaseName, testTargets } from '../test-env';

describe('testTargets', () => {
  const dev = {
    DATABASE_URL: 'postgres://homemanager:devpassword@localhost:5432/homemanager',
    REDIS_URL: 'redis://localhost:6379',
  };

  it('moves local runs to the dev database name plus _test, keeping credentials and host', () => {
    const t = testTargets(dev)!;
    expect(t.databaseUrl).toBe('postgres://homemanager:devpassword@localhost:5432/homemanager_test');
    expect(databaseName(t.databaseUrl)).toBe('homemanager_test');
  });

  it('moves Redis to its own database number', () => {
    expect(testTargets(dev)!.redisUrl).toBe(`redis://localhost:6379/${TEST_REDIS_DB}`);
    expect(testTargets({ ...dev, REDIS_URL: 'redis://:pw@cache:6380/0' })!.redisUrl)
      .toBe(`redis://:pw@cache:6380/${TEST_REDIS_DB}`);
  });

  it('does not add _test twice', () => {
    const t = testTargets({ ...dev, DATABASE_URL: 'postgres://u:p@localhost:5432/homemanager_test' })!;
    expect(databaseName(t.databaseUrl)).toBe('homemanager_test');
  });

  it('uses TEST_DATABASE_URL and TEST_REDIS_URL when given', () => {
    const t = testTargets({
      ...dev,
      TEST_DATABASE_URL: 'postgres://u:p@db:5432/other_test',
      TEST_REDIS_URL: 'redis://localhost:6379/9',
    })!;
    expect(t).toEqual({ databaseUrl: 'postgres://u:p@db:5432/other_test', redisUrl: 'redis://localhost:6379/9' });
  });

  it("leaves CI's own services alone", () => {
    expect(testTargets({ ...dev, CI: 'true' })).toBeNull();
  });

  it('changes nothing when no database is configured, so unit tests still run', () => {
    expect(testTargets({})).toBeNull();
  });
});
