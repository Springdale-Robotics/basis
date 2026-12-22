/**
 * Grader for the photo-import eval. Pure functions, no I/O.
 *
 * Compares the recipe Basis would save from a photo against a hand-verified
 * answer key. Deliberately forgiving about form (spelling of units, fraction
 * style, punctuation, where steps are split) and strict about substance: the
 * right title, every ingredient found and none invented, all the method text
 * present and nothing added, tips kept out of the steps, and none of the
 * photo's unrelated text (stickers, coupons, binder tabs) leaking in.
 */

export interface Expected {
  id: string;
  expectNoText: boolean;
  ingredientsInProse: boolean;
  methodPartial: boolean;
  title: string | null;
  servings?: number | null;
  ingredients: string[];
  method: string;
  notes: string[];
  mustNotContain: string[];
  /** Allowed in the description (labels, attribution) but not as a step or ingredient. */
  notInSteps?: string[];
  /** Other text on the card that may appear in the description (attribution). */
  otherText?: string[];
}

export interface ImportedIngredient {
  quantity?: number | null;
  unit?: string | null;
  name: string;
  notes?: string | null;
}

export interface ImportedRecipe {
  title: string;
  description?: string;
  servings?: number;
  ingredients: ImportedIngredient[];
  instructions: string[];
}

export type Outcome = { kind: 'recipe'; recipe: ImportedRecipe } | { kind: 'no_text' };

export interface Grade {
  pass: number;
  title_ok: number;
  ingr_recall: number;
  ingr_precision: number;
  qty_ok: number;
  method_recall: number;
  method_precision: number;
  desc_precision: number;
  notes_ok: number;
  must_not_ok: number;
  servings_ok: number;
  steps: number;
}

const THRESHOLDS = { ingredient: 0.6, title: 0.85, ingrPass: 0.9, methodPass: 0.95, noteFound: 0.8, proseCovered: 0.7 };

// ---------------------------------------------------------------- normalising

const UNICODE_FRACTIONS: Record<string, string> = {
  '½': ' 1/2', '¼': ' 1/4', '¾': ' 3/4', '⅓': ' 1/3', '⅔': ' 2/3', '⅛': ' 1/8', '⅜': ' 3/8', '⅝': ' 5/8', '⅞': ' 7/8',
};

// Spelling variants of the same unit, so "3 c." and "3 cups" compare equal.
// This normalises the grader's comparison only; it is not parsing logic.
const UNIT_CANON: Record<string, string> = {
  c: 'cup', cup: 'cup', cups: 'cup',
  t: 'tsp', tsp: 'tsp', tsps: 'tsp', teaspoon: 'tsp', teaspoons: 'tsp',
  tbsp: 'tbsp', tbs: 'tbsp', tbsps: 'tbsp', tablespoon: 'tbsp', tablespoons: 'tbsp',
  lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb',
  oz: 'oz', ounce: 'oz', ounces: 'oz',
  pkg: 'pkg', package: 'pkg', packages: 'pkg',
  qt: 'qt', quart: 'qt', quarts: 'qt',
  sq: 'sq', square: 'sq', squares: 'sq',
  min: 'min', mins: 'min', minute: 'min', minutes: 'min',
  hr: 'hr', hrs: 'hr', hour: 'hr', hours: 'hr',
};

const fmt = (n: number) => String(Math.round(n * 1000) / 1000);

export function normalise(text: string): string {
  // Unicode fractions first, then strip accents (à → a).
  let s = text.replace(/[½¼¾⅓⅔⅛⅜⅝⅞]/g, (f) => UNICODE_FRACTIONS[f]).normalize('NFD').replace(/[̀-ͯ]/g, '');
  s = s.toLowerCase().replace(/&/g, ' and ').replace(/°/g, ' ');
  s = s.replace(/(\d)\s*-\s*(\d+\/\d+)/g, '$1 $2'); // 1-1/2 → 1 1/2
  // Mixed and plain fractions to decimals: "1 1/2" → 1.5, "2/3" → 0.667.
  s = s.replace(/(\d+)\s+(\d+)\/(\d+)/g, (_, w, n, d) => fmt(Number(w) + Number(n) / Number(d)));
  s = s.replace(/(\d+)\/(\d+)/g, (_, n, d) => fmt(Number(n) / Number(d)));
  s = s.replace(/(\d)([a-z])/g, '$1 $2'); // glued units: "1c." → "1 c."
  s = s.replace(/(\d)\.(\d)/g, '$1\u0000$2'); // protect decimal points
  s = s.replace(/[^a-z0-9\u0000]+/g, ' ').replace(/\u0000/g, '.');
  return s
    .split(' ')
    .filter(Boolean)
    .map((t) => UNIT_CANON[t] ?? t)
    .join(' ');
}

const tokens = (text: string) => (text ? normalise(text).split(' ').filter(Boolean) : []);
const isNumber = (t: string) => /^\d+(\.\d+)?$/.test(t);

// ---------------------------------------------------------------- similarity

function editDistance(x: string, y: string): number {
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[y.length];
}

/** Same word, allowing a slip of spelling in longer words ("unsweetned" ≈ "unsweetened"). Numbers must match exactly. */
function sameWord(x: string, y: string): boolean {
  if (x === y) return true;
  if (isNumber(x) || isNumber(y)) return false;
  if (x + 's' === y || y + 's' === x || x + 'es' === y || y + 'es' === x) return true; // corn/corns, egg/eggs
  if (Math.min(x.length, y.length) < 5) return false;
  return editDistance(x, y) <= (Math.min(x.length, y.length) >= 8 ? 2 : 1);
}

function dice(a: string[], b: string[]): number {
  if (!a.length && !b.length) return 1;
  const left = [...a];
  let common = 0;
  for (const t of b) {
    const k = left.findIndex((u) => sameWord(u, t));
    if (k >= 0) { common++; left.splice(k, 1); }
  }
  return (2 * common) / (a.length + b.length);
}

/** Longest common subsequence length of two token lists. */
function lcs(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Character-level similarity ignoring spaces and punctuation ("Nut Zucchini" ≈ "Nutzucchini"). */
function charSimilarity(a: string, b: string): number {
  const x = normalise(a).replace(/ /g, '');
  const y = normalise(b).replace(/ /g, '');
  if (!x.length && !y.length) return 1;
  return 1 - editDistance(x, y) / Math.max(x.length, y.length);
}

/** Share of `part`'s characters found in order in `whole`, ignoring spaces ("icecream" ≈ "ice cream"). */
function charCoverage(part: string, whole: string): number {
  const x = normalise(part).replace(/ /g, '');
  const y = normalise(whole).replace(/ /g, '');
  if (!x.length) return 1;
  return lcs([...x], [...y]) / x.length;
}

const ingredientText = (i: ImportedIngredient) =>
  [i.quantity != null ? fmt(i.quantity) : '', i.unit ?? '', i.name, i.notes ?? ''].join(' ');

/**
 * Greedy best-first one-to-one matching of expected lines to imported
 * ingredients, then a second pass for one card line written as two
 * ingredients (or two card lines merged into one): a leftover line joins an
 * existing match when adding it makes that match better.
 */
function matchIngredients(expected: string[], imported: ImportedIngredient[]): { pairs: Array<[number, number]>; matchedOutputs: number } {
  const exp = expected.map(tokens);
  const out = imported.map((i) => tokens(ingredientText(i)));
  const pairs: Array<[number, number, number]> = [];
  exp.forEach((e, i) => out.forEach((o, j) => pairs.push([dice(e, o), i, j])));
  pairs.sort((p, q) => q[0] - p[0]);
  const usedE = new Set<number>();
  const usedO = new Set<number>();
  const matches: Array<[number, number]> = [];
  for (const [score, i, j] of pairs) {
    if (score < THRESHOLDS.ingredient) break;
    if (usedE.has(i) || usedO.has(j)) continue;
    usedE.add(i);
    usedO.add(j);
    matches.push([i, j]);
  }
  const primary = [...matches];
  exp.forEach((e, k) => {
    if (usedE.has(k)) return;
    const hit = primary.find(([i, j]) => { const d = dice([...exp[i], ...e], out[j]); return d > dice(exp[i], out[j]) && d >= THRESHOLDS.ingredient; });
    if (hit) { usedE.add(k); matches.push([k, hit[1]]); }
  });
  out.forEach((o, k) => {
    if (usedO.has(k)) return;
    const hit = primary.find(([i, j]) => { const d = dice(exp[i], [...out[j], ...o]); return d > dice(exp[i], out[j]) && d >= THRESHOLDS.ingredient; });
    if (hit) usedO.add(k);
  });
  return { pairs: matches, matchedOutputs: usedO.size };
}

// ---------------------------------------------------------------- grading

const ZERO: Grade = {
  pass: 0, title_ok: 0, ingr_recall: 0, ingr_precision: 0, qty_ok: 0,
  method_recall: 0, method_precision: 0, desc_precision: 0, notes_ok: 0, must_not_ok: 0, servings_ok: 0, steps: 0,
};

export function grade(expected: Expected, outcome: Outcome): Grade {
  if (expected.expectNoText) {
    // Correctly reporting "no text" means nothing was missed and nothing invented.
    if (outcome.kind !== 'no_text') return { ...ZERO };
    return { pass: 1, title_ok: 1, ingr_recall: 1, ingr_precision: 1, qty_ok: 1, method_recall: 1, method_precision: 1, desc_precision: 1, notes_ok: 1, must_not_ok: 1, servings_ok: 1, steps: 0 };
  }
  if (outcome.kind === 'no_text') return { ...ZERO };

  const r = outcome.recipe;
  const steps = r.instructions.filter((s) => s.trim());
  const stepTokens = tokens(steps.join(' '));
  const descTokens = tokens(r.description ?? '');

  // Title
  const title_ok = expected.title == null ? 1 : charSimilarity(expected.title, r.title ?? '') >= THRESHOLDS.title ? 1 : 0;

  // Ingredients
  let ingr_recall = 1;
  let ingr_precision = 1;
  let qty_ok = 1;
  if (expected.ingredientsInProse) {
    // No list on the card: anything listed must come from the card's text.
    const card = tokens(`${expected.method} ${expected.notes.join(' ')}`);
    const onCard = (w: string) => card.some((c) => sameWord(c, w));
    const named = r.ingredients.map((i) => tokens(i.name).filter((t) => !isNumber(t)));
    const covered = named.filter((t) => t.length && t.filter(onCard).length / t.length >= THRESHOLDS.proseCovered);
    ingr_precision = named.length ? covered.length / named.length : 1;
  } else {
    const { pairs: matches, matchedOutputs } = matchIngredients(expected.ingredients, r.ingredients);
    ingr_recall = expected.ingredients.length ? matches.length / expected.ingredients.length : 1;
    ingr_precision = r.ingredients.length ? matchedOutputs / r.ingredients.length : expected.ingredients.length ? 0 : 1;
    // Quantities: the leading number (and its unit, when the line has a
    // standard one) of each expected line vs the matched import.
    const units = new Set(Object.values(UNIT_CANON));
    const withQty = expected.ingredients
      .map((line, i) => { const t = tokens(line); return { i, q: t[0], unit: units.has(t[1]) ? t[1] : null }; })
      .filter((x) => x.q && isNumber(x.q));
    if (withQty.length) {
      const byExpected = new Map(matches);
      const right = withQty.filter(({ i, q, unit }) => {
        const j = byExpected.get(i);
        if (j == null) return false;
        const got = r.ingredients[j];
        const qtyRight = got.quantity != null && Math.abs(got.quantity - Number(q)) < 0.02;
        const unitRight = !unit || tokens(got.unit ?? '')[0] === unit;
        return qtyRight && unitRight;
      });
      qty_ok = right.length / withQty.length;
    }
  }

  // Method: coverage by steps + description; precision of steps against the card's text.
  const methodTokens = tokens(expected.method);
  const method_recall = methodTokens.length ? lcs(methodTokens, [...stepTokens, ...descTokens]) / methodTokens.length : 1;
  const cardTokens = tokens(`${expected.method} ${expected.notes.join(' ')}`);
  const method_precision = stepTokens.length ? lcs(stepTokens, cardTokens) / stepTokens.length : methodTokens.length ? 0 : 1;

  // Description: every word should come from the card (method, notes, title,
  // labels, attribution) — catches Claude's own commentary. Order-free.
  const cardWords = tokens([expected.title ?? '', expected.method, ...expected.notes, ...(expected.notInSteps ?? []), ...(expected.otherText ?? [])].join(' '));
  // Also accept two card words written as one ("ice cream" → "icecream").
  const allowed = [...cardWords, ...cardWords.slice(1).map((t, i) => cardWords[i] + t)];
  const desc_precision = descTokens.length
    ? descTokens.filter((t) => { const k = allowed.findIndex((a) => sameWord(a, t)); if (k < 0) return false; allowed.splice(k, 1); return true; }).length / descTokens.length
    : 1;

  // Notes: present in the description, not filed as steps.
  const notes_ok = expected.notes.every((note) => {
    const found = charCoverage(note, r.description ?? '') >= THRESHOLDS.noteFound;
    // One step at a time: against all steps joined, any short sentence's
    // letters appear "in order" somewhere and every note looks filed as a step.
    const inSteps = steps.some((step) => charCoverage(note, step) >= THRESHOLDS.noteFound);
    return found && !inSteps;
  }) ? 1 : 0;

  // Unrelated text in the photo must not leak into the recipe.
  const all = normalise([r.title, r.description ?? '', ...r.ingredients.map(ingredientText), ...steps].join(' '));
  const stepsAndIngredients = normalise([...r.ingredients.map(ingredientText), ...steps].join(' '));
  const must_not_ok =
    expected.mustNotContain.every((m) => !all.includes(normalise(m))) &&
    (expected.notInSteps ?? []).every((m) => !stepsAndIngredients.includes(normalise(m)))
      ? 1
      : 0;

  const servings_ok = expected.servings == null || r.servings === expected.servings ? 1 : 0;

  const pass =
    title_ok &&
    ingr_recall >= THRESHOLDS.ingrPass &&
    ingr_precision >= THRESHOLDS.ingrPass &&
    method_recall >= THRESHOLDS.methodPass &&
    method_precision >= THRESHOLDS.methodPass &&
    desc_precision >= THRESHOLDS.ingrPass &&
    notes_ok && // owner decision: losing a note written on the card is data loss
    must_not_ok
      ? 1
      : 0;

  const round = (n: number) => Math.round(n * 1000) / 1000;
  return {
    pass, title_ok,
    ingr_recall: round(ingr_recall), ingr_precision: round(ingr_precision), qty_ok: round(qty_ok),
    method_recall: round(method_recall), method_precision: round(method_precision), desc_precision: round(desc_precision),
    notes_ok, must_not_ok, servings_ok, steps: steps.length,
  };
}
