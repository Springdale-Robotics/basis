/**
 * Photo-import eval runner.
 *
 * Runs real scans through the shipping code — Claude vision provider →
 * structureVisionResult → the import screen's text formatting → the recipe
 * text import — and grades the recipe Basis would save against a
 * hand-verified answer key. Photos, answers and results live outside the repo
 * (BASIS_EVAL_DIR); this script holds no household data.
 *
 *   DATABASE_URL=postgres://…/basis_eval BASIS_EVAL_DIR=~/basis-eval/photo-import \
 *     npx tsx scripts/eval/photo-import.ts --variant baseline --reps 3 [--only J,D,G]
 *
 * Needs: the basis_eval database (AI backend = claude, key saved) and the
 * ingredient parser running. Resumable: (case, rep) rows already written are skipped.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import Anthropic from '@anthropic-ai/sdk';
import { grade, type Expected, type ImportedRecipe, type Outcome } from './photo-import-grade.js';

// ---------------------------------------------------------------- safety gate
const DB = process.env.DATABASE_URL ?? '';
if (!/\/basis_eval(\?|$)/.test(DB)) {
  console.error('Refusing to run: DATABASE_URL must point at the basis_eval database, never the dev database.');
  process.exit(2);
}
const EVAL_DIR = process.env.BASIS_EVAL_DIR;
if (!EVAL_DIR || !existsSync(join(EVAL_DIR, 'expected'))) {
  console.error('Set BASIS_EVAL_DIR to the private eval folder (with photos/ and expected/).');
  process.exit(2);
}

const { values: args } = parseArgs({
  options: {
    variant: { type: 'string', default: 'baseline' },
    reps: { type: 'string', default: '3' },
    only: { type: 'string' },
    'timeout-s': { type: 'string', default: '180' },
    concurrency: { type: 'string', default: '4' },
  },
});
if (!/^(baseline|v\d+)$/.test(args.variant!)) {
  console.error('--variant must be "baseline" or v<N> (the report builder ignores other names).');
  process.exit(2);
}
const REPS = Number(args.reps);
const TIMEOUT_MS = Number(args['timeout-s']) * 1000;
const CONCURRENCY = Number(args.concurrency);

// ---------------------------------------------------------------- app code (imported after the gate)
const { db } = await import('../../src/config/database.js');
const { households, users } = await import('../../src/db/schema/index.js');
const { eq } = await import('drizzle-orm');
const { ClaudeVisionProvider, CLAUDE_VISION_PROMPT } = await import('../../src/modules/image-parse/ai-providers/claude-vision.js');
const { structureVisionResult } = await import('../../src/modules/image-parse/image-parse.service.js');
const { createImportSession, processImportSession, getImportSession } = await import('../../src/modules/recipes/recipe-import.service.js');
const { getAiBackend, getClaudeKeyStatus } = await import('../../src/modules/llm/claude/ai-backend.js');
const { getClaudeModel } = await import('../../src/modules/llm/claude/claude-model.js');
// The import screen's own formatting function (type-only imports, so it loads in Node).
const { combinePagesForEditing } = await import('../../../frontend/src/lib/recipe-utils.js');

// ---------------------------------------------------------------- usage capture (runner-only instrumentation)
interface Call { model: string; usage: Anthropic.Usage; stop_reason: string | null; text: string }
const calls = new AsyncLocalStorage<Call[]>();
const originalCreate = Anthropic.Messages.prototype.create;
Anthropic.Messages.prototype.create = async function (this: Anthropic.Messages, ...a: Parameters<typeof originalCreate>) {
  const res = (await (originalCreate as any).apply(this, a)) as Anthropic.Message;
  calls.getStore()?.push({
    model: res.model,
    usage: res.usage,
    stop_reason: res.stop_reason,
    text: res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join(''),
  });
  return res;
} as typeof originalCreate;

// ---------------------------------------------------------------- setup checks
if ((await getAiBackend()) !== 'claude' || (await getClaudeKeyStatus()).state !== 'set') {
  console.error('basis_eval must have the AI backend set to Claude with a readable key.');
  process.exit(2);
}
const model = await getClaudeModel();

async function evalIdentity(): Promise<{ householdId: string; userId: string }> {
  const email = 'photo-import-eval@eval.local';
  const existing = await db.query.users.findFirst({ where: eq(users.email, email) });
  if (existing) return { householdId: existing.householdId, userId: existing.id };
  const [hh] = await db.insert(households).values({ name: 'Photo import eval' }).returning();
  const [u] = await db
    .insert(users)
    .values({ householdId: hh.id, email, passwordHash: 'x', displayName: 'Eval', role: 'admin' })
    .returning();
  return { householdId: hh.id, userId: u.id };
}
const { householdId, userId } = await evalIdentity();

// ---------------------------------------------------------------- cases
interface Case { id: string; item: Expected & { label: string; photos: string[]; photoPairs?: string[][]; combine?: boolean }; photos: string[] }
const items = await Promise.all(
  (await readdir(join(EVAL_DIR, 'expected')))
    .filter((f) => /^[A-Z]\.json$/.test(f))
    .sort()
    .map(async (f) => JSON.parse(await readFile(join(EVAL_DIR, 'expected', f), 'utf8'))),
);
const only = args.only?.split(',').map((s) => s.trim().toUpperCase());
const cases: Case[] = items
  .filter((it) => !only || only.includes(it.id))
  .flatMap((it) =>
    it.combine
      ? (it.photoPairs as string[][]).map((pair, k) => ({ id: `${it.id}-${k + 1}`, item: it, photos: pair }))
      : (it.photos as string[]).map((p, k) => ({ id: `${it.id}-${k + 1}`, item: it, photos: [p] })),
  );

// ---------------------------------------------------------------- output
const FLOW = join(EVAL_DIR, 'runs');
const OUT = join(FLOW, args.variant!);
await mkdir(join(OUT, 'traces'), { recursive: true });
const RESULTS = join(OUT, 'results.jsonl');
const ERRORS = join(OUT, 'errors.jsonl');
const done = new Set<string>();
if (existsSync(RESULTS)) {
  for (const line of (await readFile(RESULTS, 'utf8')).split('\n').filter(Boolean)) {
    const r = JSON.parse(line);
    done.add(`${r.prompt_id}#${r.rep}`);
  }
}
const statePath = join(FLOW, '_state.json');
if (!existsSync(statePath)) {
  await writeFile(statePath, JSON.stringify({
    flow: 'photo-import',
    metrics: [
      { id: 'pass', label: 'pass', kind: 'binary' },
      { id: 'title_ok', label: 'title', kind: 'binary' },
      { id: 'ingr_recall', label: 'ingr found', kind: 'float' },
      { id: 'ingr_precision', label: 'ingr not invented', kind: 'float' },
      { id: 'qty_ok', label: 'quantities', kind: 'float' },
      { id: 'method_recall', label: 'method found', kind: 'float' },
      { id: 'method_precision', label: 'method not added', kind: 'float' },
      { id: 'desc_precision', label: 'desc not added', kind: 'float' },
      { id: 'notes_ok', label: 'notes', kind: 'binary' },
      { id: 'must_not_ok', label: 'no leaks', kind: 'binary' },
      { id: 'steps', label: 'steps', kind: 'float' },
    ],
    perf_fields: ['latency_s', 'usage'],
  }, null, 2) + '\n');
}

// ---------------------------------------------------------------- one run
async function importFromText(text: string): Promise<ImportedRecipe> {
  const sessionId = await createImportSession(householdId, userId, 'text', text);
  await processImportSession(sessionId, text, householdId, 'text');
  const session = await getImportSession(sessionId, householdId);
  const r = session?.parsedRecipe;
  if (!r) throw Object.assign(new Error('import produced no recipe'), { errorClass: 'harness' });
  return {
    title: r.title,
    description: r.description,
    servings: r.servings,
    ingredients: r.ingredients.map((i) => ({ quantity: i.quantity, unit: i.unit, name: i.name, notes: i.notes })),
    instructions: r.instructions,
  };
}

async function runOnce(c: Case): Promise<{ outcome: Outcome; reviewText: string | null }> {
  const provider = new ClaudeVisionProvider();
  try {
    const pages = [];
    for (const p of c.photos) {
      const result = await provider.parseImage(await readFile(join(EVAL_DIR!, 'photos', p)), 'image/jpeg', '');
      pages.push(result);
    }
    // Exactly what the import dialog does: structure each page, then combine.
    const structured = [];
    for (const page of pages) {
      const { parsedContent } = await structureVisionResult(page);
      structured.push({ rawText: page.rawText, parsedContent: parsedContent as never });
    }
    const reviewText = combinePagesForEditing(structured);
    return { outcome: { kind: 'recipe', recipe: await importFromText(reviewText) }, reviewText };
  } catch (err) {
    if (err instanceof Error && err.message === 'No readable text was found in this photo.') {
      return { outcome: { kind: 'no_text' }, reviewText: null };
    }
    throw err;
  }
}

function errorClass(err: unknown): string {
  const e = err as { errorClass?: string; kind?: string; name?: string };
  if (e?.errorClass) return e.errorClass;
  if (e?.name === 'ClaudeError') return e.kind === 'refusal' ? 'refusal' : e.kind === 'truncated' ? 'truncated' : 'serving';
  if (e?.name === 'TimeoutError') return 'timeout';
  return 'harness';
}

async function runCase(c: Case, rep: number): Promise<void> {
  const store: Call[] = [];
  const started = Date.now();
  try {
    const { outcome, reviewText } = await calls.run(store, () =>
      Promise.race([
        runOnce(c),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(Object.assign(new Error(`wall-clock ceiling ${TIMEOUT_MS / 1000}s`), { name: 'TimeoutError' })), TIMEOUT_MS)),
      ]),
    );
    const latency_s = Math.round((Date.now() - started) / 100) / 10;
    for (const call of store) {
      if (call.model !== model.id) throw Object.assign(new Error(`served model ${call.model} ≠ resolved ${model.id}`), { errorClass: 'model_mismatch' });
    }
    const g = grade(c.item, outcome);
    const usage = store.reduce(
      (u, call) => ({
        input_tokens: u.input_tokens + call.usage.input_tokens,
        output_tokens: u.output_tokens + call.usage.output_tokens,
        cache_read_input_tokens: u.cache_read_input_tokens + (call.usage.cache_read_input_tokens ?? 0),
        cache_creation_input_tokens: u.cache_creation_input_tokens + (call.usage.cache_creation_input_tokens ?? 0),
      }),
      { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    );
    const row = {
      prompt_id: c.id,
      rep,
      prompt: c.item.label,
      tags: [c.item.id, c.photos.length > 1 ? 'multi-photo' : 'single-photo'],
      status: 'ok',
      stop_reason: store.at(-1)?.stop_reason ?? null,
      grade: g,
      model: model.id,
      claude_calls: store.length,
      usage,
      latency_s,
      meta: { photos: c.photos, outcome: outcome.kind },
    };
    await appendFile(RESULTS, JSON.stringify(row) + '\n');
    const trace = [
      { role: 'system', content: CLAUDE_VISION_PROMPT },
      { role: 'user', content: `[${c.photos.length} photo(s): ${c.photos.join(', ')}]` },
      ...store.map((call) => ({ role: 'assistant', content: call.text })),
      { role: 'tool_result', content: reviewText ?? '(no readable text)' },
      { role: 'assistant', content: JSON.stringify(outcome, null, 2) },
    ];
    await writeFile(join(OUT, 'traces', `${c.id}_rep${rep}.json`), JSON.stringify(trace, null, 2));
    process.stdout.write(`${c.id} rep${rep}: pass=${g.pass} (${latency_s}s)\n`);
  } catch (err) {
    const usage = store.map((call) => call.usage);
    await appendFile(ERRORS, JSON.stringify({ prompt_id: c.id, rep, error_class: errorClass(err), message: String((err as Error)?.message ?? err), model: model.id, usage }) + '\n');
    process.stdout.write(`${c.id} rep${rep}: ERROR ${errorClass(err)} — ${(err as Error)?.message}\n`);
  }
}

// ---------------------------------------------------------------- run all, bounded concurrency
const queue = cases.flatMap((c) => Array.from({ length: REPS }, (_, r) => ({ c, rep: r })).filter(({ rep }) => !done.has(`${c.id}#${rep}`)));
console.log(`${cases.length} cases × ${REPS} reps on ${model.id}; ${queue.length} to run (${done.size} already done)`);
const t0 = Date.now();
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) await runCase(job.c, job.rep);
  }),
);

// ---------------------------------------------------------------- summary
const rows = existsSync(RESULTS) ? (await readFile(RESULTS, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const n = rows.length;
const p = n ? rows.reduce((s, r) => s + r.grade.pass, 0) / n : 0;
const ci = n ? 1.96 * Math.sqrt((p * (1 - p)) / n) : 0;
console.log(`\npass ${(p * 100).toFixed(0)}% ±${(ci * 100).toFixed(0)} (n=${n}, ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
const byItem = new Map<string, any[]>();
for (const r of rows) byItem.set(r.tags[0], [...(byItem.get(r.tags[0]) ?? []), r]);
for (const [id, rs] of [...byItem.entries()].sort()) {
  const steps = rs.map((r) => r.grade.steps);
  console.log(`  ${id}: pass ${rs.filter((r) => r.grade.pass).length}/${rs.length}, steps ${Math.min(...steps)}–${Math.max(...steps)}`);
}
process.exit(0);
