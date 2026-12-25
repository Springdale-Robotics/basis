import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { sql as text } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../../src/config/index.js';
import { db, enterRlsContext, sql } from '../../src/config/database.js';
import { authMiddleware } from '../../src/middleware/auth.middleware.js';
import { holdConnectionWhileWorking } from '../../src/middleware/request-db.middleware.js';
import { setupRouteTest, type RouteTestContext, type TestUser } from '../helpers/route-harness.js';

/**
 * Each request holds one of a few connections. However it ends, that comes back, and not while anything may still use it.
 * The real database and real sockets, as `inject` can't be broken off.
 */

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Who asks, as the database sees it. `sleep` in seconds: until then it is busy. */
const asked = async (from: Pick<typeof db, 'execute'>, sleep = 0) => {
  const [row] = await from.execute(text`SELECT current_user AS role, current_setting('app.household_id', true) AS household, pg_sleep(${sleep})::text`);
  return { role: row.role, household: row.household };
};

let real: RouteTestContext;
let [ann, bob]: TestUser[] = [];
/** A small app of the same hooks, with routes that are easy to break off at a known place. */
let app: FastifyInstance;
let port: number;
/** How far the requests got. */
let seen: string[] = [];
const reached = async (what: string, times = 1) => {
  for (let i = 0; i < 400; i++) {
    if (seen.filter((s) => s === what).length >= times) return;
    await wait(10);
  }
  throw new Error(`Never reached ${what} ${times} times: ${seen}`);
};

const area = (household: string, name: string) => text`INSERT INTO inventory_areas (household_id, name) VALUES (${household}, ${name})`;
const areas = async (name: string) => (await sql`SELECT 1 FROM inventory_areas WHERE name LIKE ${`${name}%`}`).length;

beforeAll(async () => {
  real = await setupRouteTest();
  ann = await real.createUser(await real.createHousehold('Broken A'));
  bob = await real.createUser(await real.createHousehold('Broken B'));

  app = Fastify();
  await app.register(fastifyCookie);
  await app.register(async (scope) => {
    holdConnectionWhileWorking(scope);
    const auth = { preHandler: [authMiddleware] };
    /** Two rows in one transaction, with time to be broken off between. */
    const write = async (request: FastifyRequest) => {
      const { name } = request.query as { name: string };
      const who = await db.transaction(async (tx) => {
        await tx.execute(area(request.user!.householdId, `${name} 1`));
        seen.push('writing');
        const before = await asked(tx, 0.15);
        await tx.execute(area(request.user!.householdId, `${name} 2`));
        return before;
      });
      const after = await asked(db);
      if (after.household !== who.household || after.role !== 'basis_rls') seen.push('WRONG HOUSEHOLD');
      seen.push('written');
      return who;
    };
    scope.get('/who', auth, () => asked(db, 0.02));
    scope.post('/write', auth, write);
    /** The same, with no transaction around it. */
    scope.post('/steps', auth, async (request) => {
      const { name } = request.query as { name: string };
      await db.execute(area(request.user!.householdId, `${name} 1`));
      seen.push('writing');
      await wait(150);
      await db.execute(area(request.user!.householdId, `${name} 2`));
      seen.push(`written as ${(await asked(db)).role}`);
    });
    scope.get('/nothing', auth, async () => {
      seen.push('working');
      await wait(100);
      seen.push('worked');
    });
    scope.get('/throws', auth, async () => {
      seen.push('working');
      await asked(db, 0.1);
      throw new Error('on purpose');
    });
    scope.get('/reply', auth, async (_request, reply) => {
      seen.push('working');
      await asked(db, 0.1);
      return reply.send({});
    });
    scope.get('/denied', { preHandler: [authMiddleware, async () => { seen.push('working'); await asked(db, 0.1); throw new Error('no'); }] }, async () => ({}));
    // Its auth comes before its body, so the connection is there already when that breaks off.
    scope.post('/body', { onRequest: [authMiddleware, async () => void seen.push('working')] }, async () => ({}));
    scope.get('/stream', auth, async (_request, reply) => {
      let sent = 0;
      // More than fits on the way, and never the end.
      return reply.send(new Readable({ read() { if (sent++ < 5) this.push(Buffer.alloc(1000)); }, destroy(_e, done) { seen.push('stream ended'); done(null); } }));
    });
    scope.get('/hijacked', auth, async (_request, reply) => {
      reply.hijack();
      reply.raw.write('some');
      seen.push('working');
      await asked(db, 0.1);
      reply.raw.end();
    });
    scope.get('/pool', { preHandler: [async (request: FastifyRequest) => { seen.push('asking'); request.rlsRelease = await enterRlsContext(ann.householdId); }] }, async () => { seen.push('worked'); return {}; });
    // One of two things awaited together fails, and the other is in the middle of a transaction.
    scope.post('/half', auth, async (request) => {
      const { name } = request.query as { name: string };
      void write(request).catch(() => {});
      await reached('writing');
      throw new Error(`the other of ${name} failed`);
    });
    scope.get('/kept', auth, async () => {
      await db.transaction(async (tx) => {
        void wait(150).then(() => asked(tx)).then((who) => seen.push(`late as ${who.role}`), (e: Error) => seen.push(String(e.cause ?? e)));
      });
      return {};
    });
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  // Those that still wait for a connection would keep the servers open.
  for (const { server } of [app, real.app]) server.closeAllConnections();
  // Clearing up needs one too, so without them this fails here, and at once.
  await allAreFree();
  await app.close();
  await real.close();
});

interface Asking { answer: Promise<{ status: number; body: string } | null>; breakOff: () => void; request: http.ClientRequest }

/** `answer` is null if it was broken off. */
function ask(user: TestUser, path: string, { method = 'GET', at = port, headers = {}, body }: { method?: string; at?: number; headers?: Record<string, string>; body?: string } = {}): Asking {
  const request = http.request({ host: '127.0.0.1', port: at, path, method, agent: false, headers: { cookie: `session=${user.sessionId}; csrf-token=t`, 'x-csrf-token': 't', ...headers } });
  const answer = new Promise<{ status: number; body: string } | null>((resolve) => {
    request.on('error', () => resolve(null));
    request.on('response', (response) => {
      let all = '';
      response.on('data', (part) => { all += part; seen.push('part'); });
      response.on('end', () => resolve({ status: response.statusCode!, body: all }));
      response.on('error', () => resolve(null));
    });
  });
  if (body === undefined) request.end();
  else request.write(body);
  return { answer, request, breakOff: () => request.destroy() };
}

/** Takes every connection there is at once, looks whose it is, and gives them back. */
async function everyConnection(): Promise<{ role: string; household: string }[]> {
  const all = Array.from({ length: config.DB_POOL_MAX }, () => sql.reserve());
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), 3000)));
  const got = await Promise.race([Promise.all(all), late]);
  clearTimeout(timer);
  if (!got) {
    for (const one of all) void one.then((c) => c.release());
    throw new Error('Some connections never came back');
  }
  try {
    return await Promise.all(got.map(async (c) => {
      const [row] = await c`SELECT current_user AS role, coalesce(current_setting('app.household_id', true), '') AS household, pg_current_xact_id_if_assigned() IS NULL AS free`;
      expect(row.free).toBe(true);
      return { role: row.role, household: row.household };
    }));
  } finally {
    got.forEach((c) => c.release());
  }
}

/** All are back, and none is anybody's any more. */
async function allAreFree(): Promise<void> {
  const [{ role }] = await sql`SELECT current_user AS role`;
  expect(await everyConnection()).toEqual(Array.from({ length: config.DB_POOL_MAX }, () => ({ role, household: '' })));
}

afterEach(async () => {
  seen = [];
});

describe('the connection of a request that is broken off comes back', { timeout: 10_000 }, () => {
  /** More than there are connections, so that one lost each time shows. */
  const MANY = config.DB_POOL_MAX + 2;

  it.each([
    ['while its handler reads and throws', '/throws', 'GET', 'working'],
    ['while its handler works and has nothing to answer', '/nothing', 'GET', 'working'],
    ['while its handler answers by itself', '/reply', 'GET', 'working'],
    ['while a hook refuses it', '/denied', 'GET', 'working'],
    ['in the middle of a download', '/stream', 'GET', 'part'],
    ['after the answer was taken over', '/hijacked', 'GET', 'working'],
    ['in the middle of a transaction', '/write?name=broken', 'POST', 'writing'],
  ])('%s', async (_when, path, method, place) => {
    for (let i = 0; i < MANY; i++) {
      seen = [];
      const one = ask(ann, path, { method });
      await reached(place);
      one.breakOff();
      expect(await one.answer).toBeNull();
    }
    await allAreFree();
  });

  it('in the middle of its body', async () => {
    for (let i = 0; i < MANY; i++) {
      seen = [];
      const one = ask(ann, '/body', { method: 'POST', body: '{"a":', headers: { 'content-type': 'application/json', 'content-length': '100' } });
      await reached('working');
      one.breakOff();
      await one.answer;
    }
    await allAreFree();
  });

  it('while it waits for one', async () => {
    const taken = await Promise.all(Array.from({ length: config.DB_POOL_MAX }, () => sql.reserve()));
    const all = Array.from({ length: MANY }, () => ask(ann, '/pool'));
    await reached('asking', MANY);
    all.forEach((one) => one.breakOff());
    await Promise.all(all.map((one) => one.answer));
    taken.forEach((c) => c.release());
    await reached('worked', MANY);
    await allAreFree();
  });

  it('and that of one that is answered, refused or fails', async () => {
    for (const path of ['/who', '/throws', '/nothing', '/reply', '/denied', '/hijacked']) {
      const all = await Promise.all(Array.from({ length: MANY }, () => ask(ann, path).answer));
      expect(all.every((a) => a !== null)).toBe(true);
    }
    await allAreFree();
    // Those of `inject`, which has no socket.
    for (let i = 0; i < MANY; i++) expect((await app.inject({ url: '/who', cookies: { session: ann.sessionId } })).json()).toEqual({ role: 'basis_rls', household: ann.householdId });
    await allAreFree();
  });

  it('in Basis itself, at any moment: it answers at once afterwards', async () => {
    const at = Number(new URL(real.baseUrl).port);
    for (let i = 0; i < 30; i++) {
      const one = i % 3 === 2
        ? ask(ann, '/api/v1/files/upload', { at, method: 'POST', body: '--x\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nhalf', headers: { 'content-type': 'multipart/form-data; boundary=x', 'content-length': '5000' } })
        : ask(ann, i % 3 ? '/api/v1/lists' : '/api/v1/auth/me', { at });
      await wait(i);
      one.breakOff();
      await one.answer;
    }
    const from = Date.now();
    expect((await ann.fetch('/api/v1/auth/db-context')).status).toBe(200);
    expect(Date.now() - from).toBeLessThan(2000);
    await allAreFree();
  });
});

describe('nobody gets a connection that is still in use', { timeout: 10_000 }, () => {
  it('two households at once: each sees itself only, and what was broken off is there as a whole or not at all', async () => {
    const wrong: unknown[] = [];
    const names: string[] = [];
    let isOver = false;
    const reads = Array.from({ length: 6 }, async () => {
      while (!isOver) {
        const answer = await ask(bob, '/who').answer;
        const who = JSON.parse(answer!.body);
        if (who.role !== 'basis_rls' || who.household !== bob.householdId) wrong.push(who);
      }
    });
    for (let round = 0; round < 6; round++) {
      await Promise.all([0, 1, 2, 3].map(async (n) => {
        const name = `both-${round}-${n}`;
        names.push(name);
        const one = ask(ann, `/write?name=${name}`, { method: 'POST' });
        await wait(10 + n * 60);
        one.breakOff();
        await one.answer;
      }));
    }
    isOver = true;
    await Promise.all(reads);
    await allAreFree();
    expect(wrong).toEqual([]);
    expect(seen).not.toContain('WRONG HOUSEHOLD');
    const rows = await Promise.all(names.map(areas));
    expect(rows.every((n) => n === 0 || n === 2)).toBe(true);
    expect(rows).toContain(2);
  });

  it('a handler goes on to its end on its own connection, though whoever asked is gone', async () => {
    const one = ask(ann, '/steps?name=steps', { method: 'POST' });
    await reached('writing');
    one.breakOff();
    await reached('written as basis_rls');
    expect(await areas('steps')).toBe(2);
    await allAreFree();
  });

  it('a handler that failed while something it began is in a transaction', async () => {
    const one = ask(ann, '/half?name=half', { method: 'POST' });
    expect((await one.answer)!.status).toBe(500);
    // Every other connection is asked for at once, so this one would be too.
    await allAreFree();
    expect(await areas('half')).toBe(2);
  });

  it('what kept a transaction past its request is refused', async () => {
    expect((await ask(ann, '/kept').answer)!.status).toBe(200);
    await reached('Error: A database connection was used after its request gave it back');
    expect(seen.filter((s) => s.startsWith('late as'))).toEqual([]);
    await allAreFree();
  });
});
