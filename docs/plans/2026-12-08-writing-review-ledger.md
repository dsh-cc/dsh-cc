# Fold Ledger: writing-protocol design set (rounds 1–8, 2026-12-08)

## Round 8

Review round (round 8): three-seat blind delta review of r8 (doc A sha256 `24a31aa33365200a4a152ddb4204b998855e0019e7138e8ece5ec747a791390d`; doc B unchanged). Verdicts: critic A GO (2 residual P2s, one deliberate and one one-clause) / B GO; grok A GO-WITH-CHANGES (3 P2s, all naming phrasing, $1.61, 23 turns) / B GO; codex A GO / B GO. **No new P0/P1 from any seat this round; with round 7's one P1 being traceability-only, round 8 is the second consecutive round with no new design-defect P0/P1. The loop has converged.**

### Round-8 folds

| seat·id | finding | disposition | where folded |
| --- | --- | --- | --- |
| critic r8-1 | `academic-terminology-consistency`'s symbol-reuse ban is one-directional ("one quantity never carries two symbols"); the reverse drift ("one symbol never carries two quantities") is unnamed while §2.2 claims "symbol-reuse is the same extension" | FOLDED | §5.1 — the extended instruction gains "and one symbol never carries two quantities" |
| critic r8-2 | `research-email` declares `applicableLanguages: ["zh","en"]` but `length-budget` is English-only ("hold English to ~250 words"); the genre's defining constraint is unenforceable for zh as written. This is the round-1 drop-branch — a settled *choice* (no invented Chinese figure), not a defect | RECORDED NOT FOLDED | ledger note here documented as the one known residual scope gap; the implementation may add a defensible zh budget if one is agreed, but this design does not invent one |
| grok r8-1 | the round-7 figure fold is only partly true: the stipulated clause still says "a single external/dashboard link **in place of a text answer**" (the extra-condition defect this fold was meant to remove) and "**not inline**" misses a set of figures that *is* present in the email (which the rule also forbids) | FOLDED | §5.4 item 2's figure clause rewritten as "any figure shape the rule at `:143` forbids — a **set** of figures (even when present in the email), or a single external/dashboard link that is **not** present in the email itself"; the involution removed; the `major` clause names "a banned figure shape" |
| grok r8-2 | the `:60-87` anchor still clips the last 4 lines of `brief()` (`:60-83` is `brief()`; `:85-87` is `initRun()`) | FOLDED | §7 item 2's anchor corrected to `:60-83` |
| grok r8-3 | doc A's Status line says "second consecutive round with no new P0/P1" while round 7's one P1 was traceability-only — a clean round 8 is the **third** consecutive design-clean round | FOLDED | doc A Status line rewritten to record critic r7's P1 as traceability-only, and round 8 as the second design-defect-clean round |

## Round 7

Review round (round 7): three-seat blind delta review of r7 (doc A sha256 `8d783a59648c910f431fb58c634874182da9c56af35e6b2206d9c254041636f7`; doc B unchanged). Verdicts: critic A GO-WITH-CHANGES (1 P1 + 2 P2) / B GO; grok A GO-WITH-CHANGES (4 P2, $1.72, 23 turns) / B GO; codex A GO (1 P2) / B GO. The one P1 (critic r7-1) is traceability-record debt in the unpinned ledger and doc A's status line, not a design defect; three P2 grammar/scope stipulations follow.

### Round-7 folds

| seat·id | finding | disposition | where folded |
| --- | --- | --- | --- |
| critic r7-1 | the ledger on disk had no "Round-6 folds" table and doc A's Status line was two rounds stale ("round-4 review folded / awaiting round-5") | FOLDED | this ledger's Round-6 and Round-7 sections written; doc A Status line advanced to round-7 folded / awaiting round-8 |
| critic r7-2, grok r7-1 | §3 bullet's `loadContext` list omits `snapshot` (and bullet 1 duplicates bullet 2's status account) | FOLDED | §3 bullet 2 — "every command except `init` and `status`" with `snapshot` named; duplicate removed from bullet 2 (bullet 1 keeps the one-line account) |
| grok r7-2 | the same `verbosity` stipulation classified both ordinary pleasantry wording (minor) and a question buried under courtesy (which the paragraph's own arithmetic places as `order`) | FOLDED | §5.4 item 2 rewritten as a three-way split: pleasantry wording → ordinary `verbosity` (minor); question buried under courtesy → `order`; genre-breaking length or figure-barrage → `verbosity` with the `major` sentence |
| grok r7-3 | the figure-barrage stipulation covered multi-figure/dashboard sets only, dropping a single external image; "in place of evidence" added a condition the rule does not have | FOLDED | §5.4 item 2's last clause widened to "any figure that is not inline in the email — a set of figures or a single external/dashboard link in place of a text answer" |
| codex r7-1 | the same `snapshot` omission critic r7-2 caught (folds to the one row above) | FOLDED | §3 bullet 2 (same edit as critic r7-2) |

## Round 6

Review round (round 6): three-seat blind delta review of r6 (doc A sha256 `7bf948735383ae0378ba86237b326860f9e0ba8f0ec499e73bc6ef198cdb9b96`; doc B unchanged). Verdicts: critic A GO (1 P2) / B GO; grok A GO-WITH-CHANGES (4 P2s, $2.31, 31 turns) / B GO; codex A BLOCKED only by a hash-change-during-review (its content review of the round-6 bytes found no blocking defect; the changed bytes are what follows). No new P0/P1 — first such round in the loop.

### Round-6 folds

| seat·id | finding | disposition | where folded |
| --- | --- | --- | --- |
| critic r6-1 | §7.2's input-shape list omits `runId` must be a fresh UUID v4 | FOLDED | §7 item 2 — the "fresh UUID v4 `runId`" clause added, citing `workflow-fixtures.ts:64` |
| grok r6-1 | §3 second bullet: `loadContext` appositive omits `snapshot` (which goes through the same path at `commands.lib.mjs:295-300`) | FOLDED | §3 bullet — the list completed and reworded as "every command except `init` and `status`" |
| grok r6-2 | §7 item 2 cites `tests/workflow-fixtures.ts:71`; the `brief()` builder starts at `:60` | FOLDED | §7 item 2 — the anchor corrected to `:60-87` |
| grok r6-3 | the `scope` stipulation names "faceted-or-whole-system" while the rule has no "faceted" clause | FOLDED | §5.4 item 2 — `scope` stipulation names only the whole-system ban |
| grok r6-4 | rows 10–11 omit the two other `SKILL.md:3` discovery descriptions | FOLDED | §6 rows 10–11 — both frontmatter descriptions listed, row 10's `:40` subject reworded to "the closest profile for the draft under review" |

## Round 5

Review round (round 5, critic seat reported): three-seat blind delta review of r5 (doc A sha256 `6102cce56b0ea3ddee882bf162b441c6badae4335bb12293c3db87d2c1c4ba8e`; doc B unchanged). The critic seat independently **reproduced** the §7.2 probe fix in a scratch workspace (absent-body `init` exit 0, `snapshots/` empty, `bodyHash: null`, `acceptedBodyHash` = `EMPTY_HASH` = `e3b0c44…`; `snapshot` returns an explicit hash; `compare` exit 0 with `profile: "technical"` — the first time the probe has been externally verified). Verdict (critic seat): A GO-WITH-CHANGES (1 P1 + 1 P2) / B GO. Grok and codex seats were dispatched after the critic seat returned (sequencing oversight, not a stale-seat exemption); their reports follow.

### Round-5 folds (critic seat, folded before dispatch completes)

| seat·id | finding | disposition | where folded |
| --- | --- | --- | --- |
| critic r5-1 | the round-4 fold's third clause did not land: the figure-barrage / external-dashboard-link half of `research-email-minimum-evidence` has no §5.4 category sentence; the paragraph's completeness arithmetic ("Five of the six … Three clauses") is falsified | FOLDED | §5.4 item 2 — a fourth extension clause (figure-barrage / dashboard-link) named by its own sentence; arithmetic corrected to "Five of the seven … Four `required` clauses" |
| critic r5-2 | §7.2 pins the probe's sequence and pass criteria but not its input shape (the seven schema iterations the critic needed) | FOLDED | §7 item 2 — the validated input shape cited (`tests/workflow-fixtures.ts:71`'s `brief()` fixture; top-level `{brief, replaceExisting}`; `companionPath` non-root relative; input file inside the workspace) |

## Round 4


Review round (round 4): three-seat blind delta review of r4 (doc A sha256 `399827b3ceed68a46143ed5c7197c6b880d1d8ccee2b9430f81236aaf11eb11e`; doc B sha256 `f0abf84988714922e1929c2ce8944a6bebdb605237f169c1eb856b5322c2b453`, unchanged). Verdicts: critic A GO-WITH-CHANGES (1 live P1 + 2 P2) / B GO; grok A GO-WITH-CHANGES (2 P1 + 3 P2, $1.50, 22 turns) / B GO; codex A NO-GO (1 P1 — the same probe finding) / B GO. This round did not converge (new P1s at two seats, and codex's NO-GO on the same defect).

### Round-4 folds

| seat·id | finding | disposition | where folded |
| --- | --- | --- | --- |
| critic r4-1, grok r4-1, codex r4-1 | the round-3 probe fix was itself wrong: with `operation: "write"` and a **nonexistent** body, `init` succeeds but stores **no snapshot** — `bodyHash` stays `null`, `acceptedBodyHash` becomes `EMPTY_HASH` and nothing lands under `snapshots/` (`commands.lib.mjs:79-87, 112`); the prescribed immediate `compare` then fails `PREREQUISITE_MISSING` (`mutation.lib.mjs:188-191`). Codex reproduced it in a temp workspace (init exit 0, snapshot directory empty, compare exit 4) with the existing `technical` profile — the failure is profile-independent | FOLDED (all three seats) | §7 item 2 rewritten: absent-body `init` proves the enum; then write the body, `snapshot` (loads the profile through `loadContext` and returns an explicit hash), then `compare` with `beforeHash = afterHash =` the hash `snapshot` returned; pass = exit 0, `profile === "research-email"`, `mechanicalStatus === "clean"`; the "init stores the body's snapshot" claim is gone. D4 rewritten to say the absent-body init stores no snapshot |
| critic r4-2 | §5.4 item 1 claims `major`-eligibility "exactly as the rubric's category table already reads" while the `verbosity` row (`formula restated in words`) is a concision category the rubric stock-grades `minor` (`review-rubric.md:87-88`) | FOLDED | §5.4 item 1 — the first four mappings named as already major-eligible through their category (`review-rubric.md:80-85`); the `verbosity` mapping gets the same explicit "may be graded major" sentence the email paragraph gets |
| grok r4-2 | §5.4 item 2's remap still misglosses: pleasantries fit `verbosity` but the length cap does not (an overflow is *information*); "each of the six" is falsified by the two uncategorized shapes; `scope`'s "ordinary reading" is the table's `review-rubric.md:14`, not "the ask outruns the evidence" | FOLDED | §5.4 item 2 rewritten — five rules map to stock-glossed categories (`order`, `missing-premise`, `verbosity`); the length cap gets an explicit adoption sentence with the `major` grade; the faceted/whole-system request adopts `scope` **stipulated** as an extension and the table's reading is quoted; "no definite answer" gets its own sentence |
| grok r4-3 | §3's two bullets disagree on `status`: bullet 1 says `status` doesn't verify the enum, bullet 2 says a probe on `init` and `status` verifies only the enum | FOLDED | §3 enum bullet rewritten — `init` verifies; `status` does neither, placeholder brief named explicitly |
| grok r4-4 | three required-instruction clauses have no §5.4 label: a figure-barrage / dashboard-link (`research-email-minimum-evidence`), an invented variation number (`effect-size-and-variation`), an unstated counterexample search (`comparison-conditions`) | FOLDED | §5.4 item 1 — invented variation → `unsupported-inference`; unstated counterexample search → `missing-premise`; §5.4 item 2 — figure-barrage / dashboard-link named in the email paragraph's evidence clause |
| grok r4-5 | the Density risk's drop list pairs `academic-transfer-stated` with `research-email-plain-close` — the email close does not thin either named profile | FOLDED | §8 Density risk rewritten — per-profile weakest rule (`academic-transfer-stated` / `source-claim-limit`) |
| critic r4-3, grok r4 open unknown, codex r4 open unknown | the ledger on disk had no "Round-3 folds" table (the r3 fold was never written back — my error), and Doc A's Status line was still "round-1 review folded" three rounds later | FOLDED (process) | this ledger's Round-3 section written; Doc A Status line updated to round 4 |

### Seats and hashes actually read (round 4)

- critic: both sha256 match pins; A GWC (1 live P1 + 2 P2), B GO.
- grok: both sha256 match pins; session `01a25465-b0e2-71e2-b712-f3b49fdc5319`, $1.50, 22 turns; A GWC (2 P1 + 3 P2), B GO.
- codex: both sha256 match pins; A NO-GO (1 P1, reproduced in a temp workspace: `init` exit 0, `snapshots/` empty, `compare` exit 4 `PREREQUISITE_MISSING`), B GO.

## Round 3

Review round (round 3): three-seat blind delta review of r3 (doc A sha256 `1a518c757ae1a0f392199cb44d3ff67f21a7dde4be34be48dca8f2c2f07c82cc`; doc B sha256 `f0abf84988714922e1929c2ce8944a6bebdb605237f169c1eb856b5322c2b453`). Verdicts: critic A GO with 2 residual P2s / B GO; grok A GO-WITH-CHANGES (2 P1 + 3 P2, $1.91, 32 turns) / B GO; codex A NO-GO (1 open round-2 finding) / B GO. This round did not converge (new P1s and one open round-2 finding).

### Round-3 folds

| seat·id | finding | disposition | where folded |
| --- | --- | --- | --- |
| grok r3-1, codex r3-1 | rubric remap still unsound: question-not-first and wrong movement order are `order`, not `coverage`; missing setting/difference/trend/config is `missing-premise`, not `coverage`; a clearly worded whole-system request is not `ambiguity`; the `requiredQuestions` bridge doesn't hold; `verbosity`'s stock grade is `minor`, so a genre-breaking length needs an explicit `major` sentence | FOLDED | §5.4 item 2 rewritten per both seats (order/missing-premise/verbosity with stock glosses; explicit `major` sentence for length; `scope` adoption named as an extension for the faceted/whole-system request; "no definite answer" named) |
| critic r3-1 | `research-email-paragraph-order` instruction references "the source protocol" (a shipped prompt string with no referent outside `docs/plans/`) | FOLDED | §5.3 — provenance moved from instruction to rationale; the email table gained a `rationale` column to carry it |
| critic r3-2 | `article-review` routing prose still says "the article under review" while row 10 adds an email profile | FOLDED | §6 row 10 gains the "short inquiry rather than a document" clause, mirroring row 8 |
| grok r3-2 | the §7 probe still fails on the operation this design assigns: `init` with `operation: "write"` and an existing body fails at `commands.lib.mjs:60-63` (`replaceExisting` false); the round-2 fix proposed the body "must exist" | FOLDED | §7 item 2 rewritten first time — `operation: "write"` with a body that does not yet exist, `compare` with `beforeHash = afterHash = acceptedBodyHash` (this fold was itself disproved in round 4; see the round-4 table) |
| grok r3-3 | `effect-size-and-variation`, `comparison-conditions`, `source-claim-limit` have no §5.4 category sentence | FOLDED | §5.4 item 1 gains three `research` labels (magnitude/variation or fixed-control missing → `missing-premise`; source claim written as evidence → `unsupported-inference`) |
| grok r3-4 | §2.2 uses "measured fact" while §1/§5.1/§5.2 use "measured observation" | FOLDED | §2.2 bullet now uses "measured observation" |
| grok r3-5 | "a probe on `init` and `status` verifies only the enum" overstates `status` (placeholder brief `profile: 'technical'`, never rejects) | FOLDED | §3 enum bullet rewritten — `init` verifies the enum, `status` does neither, placeholder brief named |

## Round 2

Review round: three-seat blind delta review of r2 (doc A sha256 `8f149d313dfb338876a3a8dc9c03dac4a53d4f1f995fcdd98af5d278230f01a2`; doc B sha256 `f0abf84988714922e1929c2ce8944a6bebdb605237f169c1eb856b5322c2b453`). Verdicts: critic A GO-WITH-CHANGES (2 findings) / B GO; grok A GO-WITH-CHANGES (8 findings: 4 P1 + 4 P2, $1.81, 27 turns) / B GO; codex A NO-GO (4 findings: 3 P1 + 1 P2, 62k tokens) / B GO. Round-2 divergence read: same severity-calibration pattern as round 1 — all seats folded the same defects; codex's NO-GO is calibration over three P1s, two of which grok also found at P1 and critic confirmed at P1.

### Round-2 folds

| seat·id | finding | disposition | where folded |
| --- | --- | --- | --- |
| critic r2-1, codex r2-4, grok r2-8 | `research-source-claim-limit` in §8 → `source-claim-limit` (fold reintroduced the prefixed id it had just removed) | FOLDED | A §8 author-intent risk |
| critic r2-2 | id-convention sentence lists only 6 of 8 profiles | FOLDED | §5 convention paragraph names `technical-essay` and `natural-prose` as prefixed too |
| grok r2-1 | second severity consumer `language-editing/SKILL.md:72-73` ("a profile rule is advisory unless it is marked otherwise") unaccounted; D3 contradicted §5.3 (`research-email-plain-close` advisory vs "new research-email rules required") | FOLDED | §3 severity bullet names both consumers; D3 names both and scopes the claim (six of seven `research-email` rules required, `plain-close` advisory); §5.4 item 3 amends `SKILL.md:72-73` with one scoped sentence so `required` under `research-email` is not silently overwritten |
| grok r2-2, codex r2-2 | email rubric categories outside their glosses (`paragraph-purpose`/`coverage`/`scope` don't mean those defects), length has no category, three `required` rules unmapped | FOLDED | §5.4 item 2 remapped: pleasantries and length → `verbosity` ("words or clauses add no information a reader needs"); unanswerable question, faceted/whole-system request → `ambiguity` ("two readings with different consequences"); missing evidence / unnamed config difference / wrong movement order → `coverage` (brief's `requiredQuestions` carry the required-answer sense for a heading-free genre per D4) |
| grok r2-2 (second half), codex r2-2 (second half) | §5.4 previously promised four categories and gave three | FOLDED | §5.4 item 2 now names all six `required` rules and their category each |
| grok r2-3, codex r2-1 | load-profile fold over-claimed `language-editing` (its `SKILL.md:17-18` already reads the profile file) and mis-pointed to §6 rows 8–9 instead of 10–11 | FOLDED | §3 profile-bullet rewritten (only `article-review` lacks the instruction); §6 rows 10–11 corrected (row 10 adds the sentence to `article-review`; row 11 extends the list and amends `SKILL.md:72-73`); §5.4 item 3 retargeted |
| grok r2-4 | probe still wrong: no `record plan`/`record review` subcommand (9 commands, `record` reads `artifact.kind`); `compare` pre-checks snapshot hashes; `compare` result includes `profile` id but not rules | FOLDED | §7 item 2 — `init` with `bodyPath` so `acceptedBodyHash` is stored, then `compare` with `beforeHash` = `afterHash` = that hash (zero-edit semantic review); pass = exit 0 and `result.profile === "research-email"`; rules pinned by test 1, not the CLI |
| grok r2-5 | extended-rule bullets were ellipsis ("...existing text kept"), not the instruction the convention says to copy; "one quantity never carries two" has no object | FOLDED | §5 convention adds "extended-rule bullets print the full resulting instruction"; both extended rules now print the full merged instruction; "two symbols" |
| grok r2-6 | claim-kind label mismatch between profiles ("measured observation" vs "observed fact") | FOLDED | `academic-claim-kind-legible` now uses the §1/`compare-evidence-strength` labels: measured observation |
| grok r2-7 | `academic-quantity-object-named` reads as a closed ML-only list in a general academic profile | FOLDED | list marked as examples ("e.g. …") |
| grok r2-8 (first half) | third unused `PROFILES` importer uncounted (`check-profile.lib.mjs:17`) | FOLDED | §3 profile-schema bullet and enum bullet name all three importers |
| codex r2-3 | `pnpm check:readme --write` cannot repin hashes (root script is `check-readme.mjs && marketplace.test.mjs`; `--write` lands on the second command) | FOLDED | §6 row 15 — `node scripts/check-readme.mjs --write`, then `pnpm check:readme` |

## Round 1

Review round: three-seat blind review of v1 (doc A sha256 `f860a47fb4e8d19cb33e1532184735d07f6d38c22a7542b77780814d00773d3f`; doc B sha256 `1bf0cfd4994c744599061947f708129976f7d291584b84c7bb0f4c6266f0dece`). Verdicts: critic A GO-WITH-CHANGES / B GO; grok A NO-GO (2 P0) / B GO-WITH-CHANGES; codex A NO-GO (6 P1) / B NO-GO (1 P1). Severity-divergence read: all three seats accept the D1–D5 architecture; the NO-GO/GWC gap is severity calibration over the same defects.

Vocabulary: critic uses P1/P2; grok P0–P2 (its P0 maps to the brief's two worst rungs); codex P1/P2.

## Document A

| seat·id | finding (short) | disposition | where folded / evidence |
| --- | --- | --- | --- |
| critic 1, grok 1 (P0), codex 2 | `research-compare-evidence-strength` is a nonexistent id; real id is `compare-evidence-strength`; new research rules must match the file's bare-id convention | FOLDED | A §1 table, §2.2, §5 convention paragraph, §5.2 header and table — bare ids, existing sentence kept, "stops being a scalar" sentence deleted |
| critic 2, grok 7, codex 9 | `loadProfile` fails `INVALID_INPUT` on a missing file (hard-fail both directions); "silent null / opposite failure modes" is stale vs `state.lib.mjs:53-61`; `plan-research`/`review-proposal` import without using | FOLDED | A §3 bullets 1–2 rewritten; invariant reframed as preventive three-way equality |
| critic 3, grok 3, codex 8 | severity story: pick one theory; `required` is not a gate; the rubric paragraph is what names category/severity; `findings-present` anchor and finalize semantics corrected ("five, not four") | FOLDED | A §3 severity bullet, D3 rewritten, §5.4 items 1–2 rewritten with explicit category mapping; nothing newly gated |
| critic 4, grok 8, codex 3 | probe: `--profile` flag does not exist; `init`/`status` never load the profile | FOLDED | A §7 item 2 — input JSON with `brief.profile`, then a profile-loading command (`record plan` / `compare`) |
| critic 5, grok 9 | "six profiles without structure" → seven; D3 count four → five | FOLDED | A D3, D4 |
| critic 6, grok 5 | length budget: floor 150 pressures padding; "equivalent in Chinese" undefined | FOLDED | `research-email-length-budget` — cap ~250 English words, no floor, no invented Chinese figure (drop-branch of grok's fix) |
| critic 8, grok 2 (P0), codex 1 | sync surfaces missed: `README.md:18-19` genre sentence; `article-writing/SKILL.md:3` trigger description; `SKILL.md:67-83` genre paragraph; article-review/language-editing load-profile instruction absent | FOLDED | A §3 surfaces bullet rewritten (genre-prose sweep method named), §6 rows 7–11 and 14, §5.4 item 3 |
| critic 7, grok 6, codex 4/5 | §4/§5 source obligations with no instruction: first-use definition; counterexamples; transfer to reader's regime; the no-debug restriction; mechanism sentence inside instruction not rationale | FOLDED / PARTIALLY | `academic-terminology-consistency` extended; `academic-transfer-stated` added; `comparison-conditions` gains counterexamples; `research-email-answerable-questions` gains the debug restriction; `academic-claim-kind-legible` instruction takes the mechanism sentence. "Prefer familiar objects" and "toy example" REJECTED as rules — editorial judgments with no decidable violation; recorded as deliberate non-carried in §2.2 |
| grok 4 | `academic-formula-prose-split` self-contradictory | FOLDED | rewritten as `academic-formula-prose-division` (allowed sentence vs forbidden restatement) |
| grok 10 | email rules ship figure constraints while both docs say A has no figure rules; "self-contained" used without criteria | FOLDED | §5.3 — "present in the email itself" instead of "self-contained"; explicit composition-vs-authoring boundary sentence |
| codex 6 | email rule unconditionally forbids needed context/hedge | FOLDED | §5.4 item 2 — gratuitous vs accuracy-required distinction |
| codex 7 | four-paragraph shape not encoded | FOLDED | `research-email-paragraph-order` rule added (D4: order as rule, not H2 skeleton) |
| codex 8 | §8 demotion cost claim misstated | FOLDED | §8 severity risk rewritten |
| codex 9 | anchors off (mutation 345-355 vs 340-358; structure count) | FOLDED | §3 severity bullet, D4 |
| codex 2 (second half) | new research rule ids prefix-break the file convention | FOLDED | §5 convention paragraph (bare research ids) |

## Document B

| seat·id | finding (short) | disposition | where folded / evidence |
| --- | --- | --- | --- |
| critic 9, grok 11, codex 10 | "not mechanically checkable" is too coarse: Markdown-tier checks exist today; format-conditional checks (legend-if-multi-series, contrast, collisions, clipping, data-to-mark fidelity, cross-figure encodings) are real | FOLDED | B §3.1 middle tier + §3.2 three-tier list; legend conditional on >1 series; authoring rules made conditional on figure type |
| grok 12 (P2) | "owned by name" overclaim; misquoted rubric sentences ("Mechanical equality does not establish semantic equality" `:129`); "every check passes" too strong for technical-essay; `figureRules` moves `validateProfile`, not the outline matcher | FOLDED | B §5 closing sentence; §3.2 quote corrected; §2 consequence 1 reworded; §3.1 option (b) rewritten |
| codex 11 | unconditional authoring rules across incompatible figure types; paragraph-length test not a two-jobs test | FOLDED | §3.1 — conditional phrasing throughout; one-insight rule restated as "statable takeaway" |
| codex 12 | deferral reasoning: missing script verdict ≠ unhonorable rule; "trains the model to ignore rules" is unevidenced | FOLDED | B §1 rewritten — deferral grounded in missing runtime/artifact/inspection contracts |

## Round-1 seats and hashes actually read

- critic: both sha256 match pins; verdict document A GWC / B GO (9 findings A, 0 B).
- grok: both sha256 match pins; session `01a2535b-7763-72b3-b642-26a052049664`, $2.19, 33 turns; A NO-GO (2 P0), B GWC. Finding 3 tail recovered untruncated from the session store.
- codex: both sha256 match pins; 74,086 tokens; A NO-GO, B NO-GO (12 findings total across A+B).
