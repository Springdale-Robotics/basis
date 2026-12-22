import { describe, expect, it } from 'vitest';
import {
  grade,
  normalise,
  type Expected,
  type ImportedRecipe,
} from '../../scripts/eval/photo-import-grade.js';

const card: Expected = {
  id: 'X',
  expectNoText: false,
  ingredientsInProse: false,
  methodPartial: false,
  title: 'Chocolate-Nut Zucchini Cake',
  servings: 10,
  ingredients: ['3 sq. unsweetened chocolate', '1½ tsp. baking powder', '3 c. finely grated zucchini', '4 eggs'],
  method: 'Melt chocolate over hot, not boiling, water. Let cool. Preheat oven to 350°. Bake 1 hour 15 minutes.',
  notes: ['Excellent à la mode with french vanilla ice cream.'],
  mustNotContain: ["Here's what's cookin"],
};

// What a perfect import of `card` looks like after the CRF split.
const perfect: ImportedRecipe = {
  title: 'Chocolate-Nut Zucchini Cake',
  description: 'Excellent à la mode with french vanilla ice cream.',
  servings: 10,
  ingredients: [
    { quantity: 3, unit: 'sq.', name: 'unsweetened chocolate' },
    { quantity: 1.5, unit: 'teaspoon', name: 'baking powder' },
    { quantity: 3, unit: 'cup', name: 'zucchini', notes: 'finely grated' },
    { quantity: 4, name: 'eggs' },
  ],
  instructions: ['Melt chocolate over hot, not boiling, water.', 'Let cool.', 'Preheat oven to 350°.', 'Bake 1 hour 15 minutes.'],
};

describe('normalise', () => {
  it('treats unicode, mixed and decimal fractions alike', () => {
    expect(normalise('1½ tsp')).toBe(normalise('1-1/2 teaspoon'));
    expect(normalise('1.5 teaspoons')).toBe(normalise('1 ½ tsp.'));
  });
  it('treats unit spellings alike', () => {
    expect(normalise('3 c. flour')).toBe(normalise('3 cups flour'));
    expect(normalise('1 Tbsp butter')).toBe(normalise('1 tablespoon butter'));
  });
});

describe('normalise, glued units', () => {
  it('splits a number from a unit written without a space', () => {
    expect(normalise('Add 1c.')).toBe(normalise('Add 1 c.'));
    expect(normalise('a 2qt. dish')).toBe(normalise('a 2 qt dish'));
  });
});

describe('grade', () => {
  it('accepts one card line split into two ingredients, or two merged into one', () => {
    const two: Expected = { ...card, ingredients: ['Romano grated cheese', 'salt'], method: card.method, notes: [] };
    const merged = { ...perfect, description: undefined, ingredients: [{ name: 'cheese - salt', notes: '(Romano grated)' }] };
    const g = grade(two, { kind: 'recipe', recipe: merged });
    expect(g.ingr_recall).toBe(1);
    expect(g.ingr_precision).toBe(1);
    const one: Expected = { ...two, ingredients: ['Romano grated cheese—salt'] };
    const split = { ...merged, ingredients: [{ name: 'Romano grated cheese' }, { name: 'salt' }] };
    const h = grade(one, { kind: 'recipe', recipe: split });
    expect(h.ingr_recall).toBe(1);
    expect(h.ingr_precision).toBe(1);
  });

  it('oracle: a perfect import passes every check', () => {
    const g = grade(card, { kind: 'recipe', recipe: perfect });
    expect(g.pass).toBe(1);
    expect(g.ingr_recall).toBe(1);
    expect(g.ingr_precision).toBe(1);
    expect(g.method_recall).toBeGreaterThanOrEqual(0.95);
    expect(g.method_precision).toBeGreaterThanOrEqual(0.95);
    expect(g.qty_ok).toBe(1);
    expect(g.notes_ok).toBe(1);
  });

  it('null: an empty import fails', () => {
    const g = grade(card, { kind: 'recipe', recipe: { title: '', instructions: [], ingredients: [] } });
    expect(g.pass).toBe(0);
    expect(g.ingr_recall).toBe(0);
    expect(g.method_recall).toBe(0);
  });

  it('step boundaries do not matter', () => {
    const merged = { ...perfect, instructions: [perfect.instructions.join(' ')] };
    expect(grade(card, { kind: 'recipe', recipe: merged }).pass).toBe(1);
  });

  it('an invented ingredient lowers precision and fails', () => {
    const extra = { ...perfect, ingredients: [...perfect.ingredients, { quantity: 2, unit: 'cup', name: 'raisins' }] };
    const g = grade(card, { kind: 'recipe', recipe: extra });
    expect(g.ingr_precision).toBeLessThan(0.9);
    expect(g.pass).toBe(0);
  });

  it('an invented step lowers method precision and fails', () => {
    const extra = { ...perfect, instructions: [...perfect.instructions, 'Frost with cream cheese icing and chill overnight before serving.'] };
    const g = grade(card, { kind: 'recipe', recipe: extra });
    expect(g.method_precision).toBeLessThan(0.95);
    expect(g.pass).toBe(0);
  });

  it('a wrong quantity is caught', () => {
    const wrong = { ...perfect, ingredients: perfect.ingredients.map((i, n) => (n === 1 ? { ...i, quantity: 15 } : i)) };
    expect(grade(card, { kind: 'recipe', recipe: wrong }).qty_ok).toBeLessThan(1);
  });

  it('text that must not appear fails the case', () => {
    const leaked = { ...perfect, instructions: ["Here's what's cookin': Chocolate-Nut Zucchini Cake", ...perfect.instructions] };
    const g = grade(card, { kind: 'recipe', recipe: leaked });
    expect(g.must_not_ok).toBe(0);
    expect(g.pass).toBe(0);
  });

  it('a lost note fails the case (losing card text is data loss)', () => {
    const lost = { ...perfect, description: undefined };
    const g = grade(card, { kind: 'recipe', recipe: lost });
    expect(g.notes_ok).toBe(0);
    expect(g.pass).toBe(0);
  });

  it('a note matches regardless of word spacing ("icecream" vs "ice cream")', () => {
    const joined = { ...perfect, description: 'Excellent à la mode with french vanilla icecream.' };
    expect(grade(card, { kind: 'recipe', recipe: joined }).notes_ok).toBe(1);
    expect(grade(card, { kind: 'recipe', recipe: joined }).desc_precision).toBe(1);
  });

  it('labels allowed in the description fail only when they become a step or ingredient', () => {
    const labelled: Expected = { ...card, mustNotContain: [], notInSteps: ['Recipe from the kitchen of'] };
    const inDesc = { ...perfect, description: 'Recipe from the kitchen of: Pat. ' + perfect.description };
    expect(grade(labelled, { kind: 'recipe', recipe: inDesc }).must_not_ok).toBe(1);
    const asStep = { ...perfect, instructions: ['Recipe from the kitchen of: Pat', ...perfect.instructions] };
    expect(grade(labelled, { kind: 'recipe', recipe: asStep }).must_not_ok).toBe(0);
  });

  it('a note in the description is not mistaken for a step when the method is long', () => {
    // Letter-level matching against all the steps joined finds any short
    // sentence "in order" somewhere in ~1,000 characters; steps are checked one by one.
    const longMethod = Array.from({ length: 15 }, (_, i) =>
      `Step ${i + 1}: combine the chocolate with flour, then let the mixture rest while the oven heats with care.`);
    const r = { ...perfect, instructions: longMethod };
    const longCard: Expected = { ...card, method: longMethod.join(' ') };
    expect(grade(longCard, { kind: 'recipe', recipe: r }).notes_ok).toBe(1);
  });

  it("Claude's own comment in the description fails the case", () => {
    const commented = { ...perfect, description: 'The card is cut off at the top, so the dish name is not visible. ' + perfect.description };
    const g = grade(card, { kind: 'recipe', recipe: commented });
    expect(g.desc_precision).toBeLessThan(0.9);
    expect(g.pass).toBe(0);
  });

  it('attribution listed as other card text is allowed in the description', () => {
    const attributed: Expected = { ...card, otherText: ['Robin Ames'] };
    const r = { ...perfect, description: 'Robin Ames. ' + perfect.description };
    expect(grade(attributed, { kind: 'recipe', recipe: r }).desc_precision).toBe(1);
    expect(grade(attributed, { kind: 'recipe', recipe: r }).pass).toBe(1);
  });

  it('a tip filed as a step fails notes_ok', () => {
    const tipAsStep = { ...perfect, description: undefined, instructions: [...perfect.instructions, ...card.notes] };
    expect(grade(card, { kind: 'recipe', recipe: tipAsStep }).notes_ok).toBe(0);
  });

  it('a missing title fails', () => {
    expect(grade(card, { kind: 'recipe', recipe: { ...perfect, title: 'Untitled Recipe' } }).title_ok).toBe(0);
  });

  it('a side with no title skips the title check', () => {
    const back: Expected = { ...card, title: null };
    expect(grade(back, { kind: 'recipe', recipe: { ...perfect, title: 'Untitled Recipe' } }).title_ok).toBe(1);
  });

  it('a simple plural matches its singular (card "both corns" → ingredient "corn")', () => {
    const prose: Expected = { ...card, ingredientsInProse: true, ingredients: [], method: 'Add cheese, both corns, muffin mix.', notes: [] };
    const r = { title: card.title!, instructions: ['Add cheese, both corns, muffin mix.'], ingredients: [{ name: 'corn' }, { name: 'eggs' }] };
    const withEggs: Expected = { ...prose, method: prose.method + ' Beat 2 egg whites.' };
    expect(grade(withEggs, { kind: 'recipe', recipe: r }).ingr_precision).toBe(1);
  });

  it('prose-only recipes: listed ingredients must appear in the card text; none listed is fine', () => {
    const prose: Expected = { ...card, ingredientsInProse: true, ingredients: [], method: 'Beat 3 eggs with 2 c. sugar. Bake at 350° 1 hr.', notes: [] };
    const ok = { title: card.title!, instructions: ['Beat 3 eggs with 2 c. sugar.', 'Bake at 350° 1 hr.'], ingredients: [{ quantity: 3, name: 'eggs' }] };
    expect(grade(prose, { kind: 'recipe', recipe: ok }).ingr_precision).toBe(1);
    expect(grade(prose, { kind: 'recipe', recipe: { ...ok, ingredients: [] } }).pass).toBe(1);
    const invented = { ...ok, ingredients: [{ quantity: 1, unit: 'cup', name: 'chocolate chips' }] };
    expect(grade(prose, { kind: 'recipe', recipe: invented }).ingr_precision).toBe(0);
  });

  it('a misspelling or dropped unit still finds the ingredient (the unit loss shows in qty, not as missing)', () => {
    const r = { ...perfect, ingredients: perfect.ingredients.map((i, n) => (n === 0 ? { quantity: 3, name: 'unsweetned chocolate' } : i)) };
    const g = grade(card, { kind: 'recipe', recipe: r });
    expect(g.ingr_recall).toBe(1);
    expect(g.ingr_precision).toBe(1);
  });

  it('a correct no-text result scores as nothing missed and nothing invented', () => {
    const blank: Expected = { ...card, expectNoText: true, title: null, ingredients: [], method: '', notes: [], mustNotContain: [] };
    const g = grade(blank, { kind: 'no_text' });
    expect(g).toMatchObject({ pass: 1, ingr_recall: 1, ingr_precision: 1, method_recall: 1, method_precision: 1, qty_ok: 1, steps: 0 });
  });

  it('the no-text photo passes only when Basis reports no readable text', () => {
    const blank: Expected = { ...card, expectNoText: true, title: null, ingredients: [], method: '', notes: [], mustNotContain: [] };
    expect(grade(blank, { kind: 'no_text' }).pass).toBe(1);
    expect(grade(blank, { kind: 'recipe', recipe: perfect }).pass).toBe(0);
    expect(grade(card, { kind: 'no_text' }).pass).toBe(0);
  });
});
