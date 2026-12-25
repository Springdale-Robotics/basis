import type { FastifyInstance, FastifyRequest } from 'fastify';
import { beginRequestDbContext } from '../config/database.js';

/** How far a request is. */
interface Course {
  /** Its hooks or its handler may still use the connection. */
  isWorking: boolean;
  /** Its handler is an async one, which says itself when it is done. */
  isHandled: boolean;
  /** The answer is out, or whoever asked is gone. */
  isClosed: boolean;
}

/**
 * Gives every request in this scope its database context, and the connection that auth reserves for it back once both are
 * true: nothing works on the request any more, and its answer is out or whoever asked is gone. Goes before the routes.
 *
 * `onResponse` is not enough. Fastify runs it on `finish` and `error` of the answer, and Node gives neither when the
 * connection was cut before the end: ten broken-off requests used up the pool. And `close` alone is too early: the handler
 * goes on, perhaps in the middle of a transaction, on a connection that somebody else's request would have by then.
 */
export function holdConnectionWhileWorking(scope: FastifyInstance): void {
  const courses = new WeakMap<FastifyRequest, Course>();
  const look = (request: FastifyRequest, now: Partial<Course>) => {
    const course = courses.get(request);
    if (!course) return;
    Object.assign(course, now);
    if (course.isClosed && !course.isWorking) void request.rlsRelease?.();
  };

  // An onRequest hook, so that the context reaches the handler (config/database.ts).
  scope.addHook('onRequest', async (request, reply) => {
    beginRequestDbContext();
    courses.set(request, { isWorking: true, isHandled: false, isClosed: reply.raw.destroyed });
    for (const event of ['finish', 'close']) reply.raw.once(event, () => look(request, { isClosed: true }));
  });

  // A hook that failed or answered by itself: no handler follows.
  scope.addHook('onSend', async (request) => {
    if (!courses.get(request)?.isHandled) look(request, { isWorking: false });
  });

  scope.addHook('onRoute', (route) => {
    const { handler } = route;
    route.handler = function (request, reply) {
      const result: unknown = handler.call(this, request, reply);
      if (result instanceof Promise) {
        look(request, { isHandled: true });
        const done = () => look(request, { isWorking: false });
        result.then(done, done);
      }
      return result;
    };
  });
}
