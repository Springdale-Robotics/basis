import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * The updater runs this, as the basis user, right after staging a new version
 * (#128). It runs the real script against a temporary /opt/basis lookalike.
 */
const SCRIPT = resolve(__dirname, '../../deploy/native/prune-old-versions.sh');

let dir: string;
const versions = () => readdirSync(join(dir, 'versions')).sort();

function addVersions(...names: string[]) {
  for (const n of names) {
    mkdirSync(join(dir, 'versions', n, 'backend'), { recursive: true });
    writeFileSync(join(dir, 'versions', n, 'backend/index.js'), 'x');
  }
}

function prune(newVersion: string, link = join(dir, 'current')) {
  return execFileSync('bash', [SCRIPT, link, newVersion], { encoding: 'utf8', stdio: 'pipe' });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'basis-prune-'));
  // As on a real box: the running version, older ones, and the one just staged.
  addVersions('20260528-051330', '0.1.40-alpha', '0.1.42-alpha', '0.1.43-alpha', '0.1.44-alpha');
  symlinkSync('versions/0.1.43-alpha', join(dir, 'current'));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('prune-old-versions.sh', () => {
  it('keeps the running version and the one just staged, and deletes the rest', () => {
    const out = prune('0.1.44-alpha');
    expect(versions()).toEqual(['0.1.43-alpha', '0.1.44-alpha']);
    expect(out).toContain('removed 0.1.40-alpha');
    expect(out).toContain('removed 20260528-051330');
  });

  it('says so when there is nothing to remove', () => {
    prune('0.1.44-alpha');
    expect(prune('0.1.44-alpha')).toContain('none to remove');
  });

  it('re-staging the running version keeps it', () => {
    prune('0.1.43-alpha');
    expect(versions()).toEqual(['0.1.43-alpha']);
  });

  it.each([
    ['', 'no new version'],
    ['../etc', 'a new version that is a path'],
    ['0.1.99-alpha', 'a new version that was never staged'],
  ])('deletes nothing with %j (%s)', (newVersion) => {
    prune(newVersion);
    expect(versions()).toHaveLength(5);
  });

  it('deletes nothing when current is not a versions/ folder', () => {
    rmSync(join(dir, 'current'));
    mkdirSync(join(dir, 'elsewhere'));
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'current'));
    expect(prune('0.1.44-alpha')).toContain('not removing anything');
    expect(versions()).toHaveLength(5);
  });

  it('deletes nothing when there is no current link', () => {
    rmSync(join(dir, 'current'));
    prune('0.1.44-alpha');
    expect(versions()).toHaveLength(5);
  });

  it("leaves files and symlinks alone and never follows a symlink's target", () => {
    mkdirSync(join(dir, 'outside'));
    writeFileSync(join(dir, 'outside', 'keep.txt'), 'x');
    symlinkSync(join(dir, 'outside'), join(dir, 'versions', 'linked'));
    writeFileSync(join(dir, 'versions', 'notes.txt'), 'x');

    prune('0.1.44-alpha');
    expect(versions()).toEqual(['0.1.43-alpha', '0.1.44-alpha', 'linked', 'notes.txt']);
    expect(existsSync(join(dir, 'outside', 'keep.txt'))).toBe(true);
  });

  it('never fails, so a cleanup problem cannot fail an update', () => {
    expect(() => prune('', '/nonexistent/current')).not.toThrow();
  });
});
