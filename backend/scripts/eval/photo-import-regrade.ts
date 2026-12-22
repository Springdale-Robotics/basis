/**
 * Re-grade a photo-import eval run from its saved traces after a grader
 * change — no Claude calls. Rewrites results.jsonl in place (keeps a .bak).
 *
 *   BASIS_EVAL_DIR=~/basis-eval/photo-import npx tsx scripts/eval/photo-import-regrade.ts --variant baseline
 */
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { grade, type Outcome } from './photo-import-grade.js';

const { values: args } = parseArgs({ options: { variant: { type: 'string', default: 'baseline' } } });
const EVAL_DIR = process.env.BASIS_EVAL_DIR;
if (!EVAL_DIR) throw new Error('Set BASIS_EVAL_DIR');
const OUT = join(EVAL_DIR, 'runs', args.variant!);
const RESULTS = join(OUT, 'results.jsonl');

const rows = (await readFile(RESULTS, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
await copyFile(RESULTS, `${RESULTS}.bak`);
let changed = 0;
for (const row of rows) {
  const expected = JSON.parse(await readFile(join(EVAL_DIR, 'expected', `${row.tags[0]}.json`), 'utf8'));
  const trace = JSON.parse(await readFile(join(OUT, 'traces', `${row.prompt_id}_rep${row.rep}.json`), 'utf8'));
  const outcome = JSON.parse(trace.at(-1).content) as Outcome;
  const g = grade(expected, outcome);
  if (JSON.stringify(g) !== JSON.stringify(row.grade)) changed++;
  row.grade = g;
}
await writeFile(RESULTS, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
const pass = rows.reduce((s, r) => s + r.grade.pass, 0);
console.log(`regraded ${rows.length} rows (${changed} changed); pass ${pass}/${rows.length}`);
