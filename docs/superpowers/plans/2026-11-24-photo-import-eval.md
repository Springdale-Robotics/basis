# Photo-import eval — plan

Date: 2026-11-24 · Status: built; baseline recorded 2026-11-24 · Branch: `feat/photo-import-eval` (off `feat/claude-ai-backend`, PR #129)

## Why

Real-key testing on one handwritten card produced three prompt or parser tweaks in an hour. One of them (re-splitting Claude's steps by rule) traded quality for consistency, and another (a phrase from one card's printed header) was fitted to that card. Both were backed out. Changes to photo import should be judged against a fixed set of real photos, not one example at a time.

## Scope

One flow: **photo → structured recipe**, as Basis produces it when Claude is the AI backend. That covers the Claude vision provider (`ClaudeVisionProvider.parseImage`), the structuring after it (`normalizeParsedContent`), and the ingredient quantity split (`addIngredientQuantities` → CRF parser). Not in scope: receipts, recipe text and URL import, the Ollama path, model comparisons. Variants compared: prompt and parsing versions only (owner decision).

## Inputs (owner decisions: start with what we have; private storage)

20 real scans from the household's Basis (`/opt/basis/data/storage/image-parse/`), covering about **11 distinct items**, plus one combined item (L, owner suggestion):

| id | item | photos | what makes it hard |
|---|---|---|---|
| A | typed recipe, partial page with tabs | 1 | page cut off at the edge |
| B | handwritten card, front (title, ingredients) | 6 | repeat photos = consistency |
| C | handwritten card, back (method only, no title) | 5 | no title; repeat photos |
| D | typed recipe, upside down, price sticker over text | 1 | orientation, occlusion |
| E | same recipe as D, close crop | 1 | partial text |
| F | typed recipe, rotated | 1 | orientation, faint print |
| G | photo of cooked food, no text | 1 | **negative**: must not invent a recipe |
| H | typed recipe sideways, handwritten signature | 1 | orientation, mixed print and handwriting |
| I | newspaper clipping, tiny print, sideways, coupon around it | 1 | small text, clutter |
| J | dense cursive card on lined paper, printed template header | 1 | handwriting, template labels, margin notes |
| K | typed recipe, rotated, ring-binder holes | 1 | orientation |
| L | **B + C imported together** (front + back of one card) | 3 pairs | the multi-photo path: pages read separately, texts joined, parsed as one recipe; the method continues across the cards |

- **Storage:** photos and expected answers live **outside the public repo**, in `~/basis-eval/photo-import/` (`photos/`, `expected/<id>.json`). The runner reads the directory from `BASIS_EVAL_DIR`. Results and transcripts go to `~/basis-eval/photo-import/runs/`, because transcripts reproduce the cards word for word.
- **Size and noise:** 20 photos × 3 runs = 60 results. With ~11 distinct items the noise floor on a pass rate is about ±13 points. That's enough to catch a clear regression (like losing the title on templated cards), not small tuning wins. Grow the set when that matters.

## Answer key (owner decision: I draft, owner verifies)

One `expected/<id>.json` per distinct item, written **by reading the photo**, not by copying Claude's output, so the key doesn't reward imitating the model under test. The owner checks every one before it's used.

```json
{
  "id": "J",
  "photos": ["…jpg"],
  "expectNoText": false,
  "partial": false,
  "title": "Chocolate-Nut Zucchini Cake",
  "servings": 10,
  "ingredients": ["3 sq. unsweetened chocolate", "3 c. unsifted flour", "…"],
  "quantities": [{ "line": 0, "quantity": 3, "unit": null }, { "line": 2, "quantity": 1.5, "unit": "teaspoon" }],
  "method": "Melt chocolate over hot, not boiling, water. Let cool. …",
  "notes": ["Excellent à la mode with french vanilla ice cream."]
}
```

`title` is `null` for C (back of card). For G, `expectNoText: true` and everything else is empty. For E, `partial: true`, so recall is scored only against what's visible.

## Grading (programmatic, no LLM judge)

Per photo per run:

| metric | definition |
|---|---|
| `pass` (headline) | `title_ok` ∧ `ingr_recall ≥ 0.9` ∧ `ingr_precision ≥ 0.9` ∧ `method_recall ≥ 0.95` ∧ `method_precision ≥ 0.95`; for G: the "no readable text" error and no recipe |
| `title_ok` | normalised title similarity ≥ 0.9 (n/a for C) |
| `ingr_recall` / `ingr_precision` | fuzzy line matching (normalised, token similarity ≥ 0.85) between output and expected ingredient lines; precision is the "nothing invented" check |
| `qty_ok` | share of expected quantity/unit pairs present after the CRF split |
| `method_recall` / `method_precision` | word-sequence coverage of the expected method by the output steps, and of the output by the card. Precision catches invented sentences; step boundaries don't matter. |
| `notes_ok` | expected notes appear in description or notes, not as steps |
| `steps` | step count. **Consistency** is reported per item across runs and repeat photos (spread of step count, identical ingredient set), not scored per case. |

Side columns: `latency_s`, `usage` (tokens), `stop_reason`/truncation, `error_class`. Errors (API failure, timeout) go to `errors.jsonl`, never scored as zero. A refusal is its own outcome.

Before the first full run: an **oracle** (expected answers fed through the grader → ~100%) and a **null** (empty result → ~0%); induced API error → `errors.jsonl`. Then a pilot on 3 photos shown to the owner for grading sign-off.

## Runner

- **Multi-photo item (L)** runs the app's "several photos, one recipe" path: each photo through the provider, the transcriptions joined in page order, then the same text parsing the import dialog triggers. The runner calls the backend function that path uses, not a copy of the frontend logic.
- **Real code path, no shared database.** A small refactor exposes the post-provider step of `processImageWithAI` as one exported function (`structureVisionResult(result, targetType)` → `{ parsedContent, warnings }`), used by both the service and the runner, so the eval exercises the shipping code rather than a copy. The runner calls `ClaudeVisionProvider.parseImage` → `structureVisionResult`.
- **Its own database:** the runner uses a throwaway `basis_eval` database (`DATABASE_URL` override, migrations applied once) to hold the Claude key and AI settings. It never touches the dev database, which avoids the test run that wiped the dev key on 2026-11-24.
- **Requires** the ingredient parser running (`localhost:8000` in dev).
- **Shape:** TypeScript script at `backend/scripts/eval/photo-import.ts`, in the repo's idiom (tsx). Writes `results.jsonl` row by row, `traces/<id>_rep<k>.json`, `errors.jsonl`. Resumable at (photo, rep). `--variant baseline|v<N>`, `--reps 3`, `--timeout-s 120`, concurrency 4, jittered backoff on 429/529. Asserts the served `model` matches the resolved one. The report comes from the Claude API skill's report builder.
- **Cost:** Haiku 5.5, ~2k input + ~1–2k output tokens per photo → roughly $0.001 per photo-run, about **$0.10 per full run**. Re-estimated from the pilot's measured usage.

## Steps

1. Copy the 20 photos into `~/basis-eval/photo-import/photos/` (already on the dev box) and draft the 11 answer files by eye → **owner verifies** (sign-off 1).
2. Refactor `structureVisionResult` out of `image-parse.service.ts` (no behaviour change; existing tests prove it).
3. Write the runner and grader; set up `basis_eval`; oracle, null and error checks.
4. Pilot on 3 photos (J, D, G); show graded results → **owner signs off on grading** (sign-off 2).
5. Baseline run on all 20 × 3, with report. Record the score in this plan.
6. Commit runner and grader to `basis` (no photos, answers or results).

## Not decided here

- Whether to grow the set (more cards, lists, receipts). Revisit after the baseline.
- A pass threshold for merging prompt changes. Decide once the baseline's spread is known.

## Results

**Answer key** verified by the owner (12/12) in a local review site. One change afterwards: J's printed labels moved to `notInSteps`, the same rule as B's attribution.

**Pilot** (J, D, G × 3) found two bugs, both fixed on #129, plus several grader bugs, each fixed with a test:

| variant | change | pass |
|---|---|---|
| baseline | code as it was | 4/9 |
| v1 | text import keeps the description (notes were deleted on save) | 7/9 |
| v2 | prompt: leave out text that isn't part of the recipe (a sticker leaked into notes) | 9/9 |

**Full baseline (v3):** all 12 items, 23 cases × 3 runs = 69, on `claude-haiku-5-5`. 91 Claude calls, $0.08, 135 s. **Pass 71% ± 11 (49/69).**

| A | B | C | D | E | F | G | H | I | J | K | L |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 3/3 | 18/18 | 5/15 | 2/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 0/9 |

Open findings:
- **L, multi-photo:** the saved title includes the name the card is attributed to, because the joined raw text is re-parsed with no structure (9/9).
- **C, back of card:** Claude lists ingredients drawn from the method (10/15), completes the opening fragment ("Mix cheese, …", 5/15), and writes its own comment as the description ("The card is cut off at the top…"). The last is not yet graded: descriptions aren't checked for invented text.
- **B, quantities:** "1-½ c" is saved as 0.5 cup on every run. Claude's transcription is right; the quantity parsing turns a hyphenated mixed number into ½. Shows as `qty_ok` 0.71, which doesn't fail a case.
- **D:** 1/3 runs paraphrase and expand abbreviations ("s & p" → salt and pepper, "min." → minutes).

## Fix rounds (2026-11-24)

All runs below were regraded with the final grader, so they compare like for like.

| variant | change (#129) | items | pass |
|---|---|---|---|
| v3 | full baseline | all | 71% ± 11 (49/69) |
| v4 | mixed numbers sent as whole + fraction; multi-photo import leads with page 1's title; prompt: no own commentary, don't complete fragments | all | 78% ± 10 |
| v5 | dropped the fragment rule (it wasn't the cause) | C, D | 3/18 |
| v6 | **text-import AI fallback copies wording instead of rewriting**, the real cause of C/D rewording | C, D | 17/18 |
| v7 | all of the above | all | **100% (69/69)**, $0.09 |

What the eval found and #129 fixed: notes deleted on save; a product sticker leaking into notes; "1-½ c" saved as ½ cup; multi-photo titles including the attribution; Claude's own commentary in descriptions; the text-import fallback rewording recipes.

**Caveats:**
- **The set is saturated** at 100% with ~11 distinct items, so it can no longer show improvements, only regressions. Grow it (more cards, lists, receipts) before tuning further.
- **The grader was corrected during this work** (spacing, plurals, glued units, merged lines, no-text scoring), each with a test. Some of those corrections came from reading these same outputs, so a fresh set would be the real check.
- **Known gap, not in pass:** the ingredient parser doesn't know "pkg." or "sq." as units (`qty_ok` 0.86 on B, 0.9 on J).
- **Variance:** 3 runs per photo, default sampling.
