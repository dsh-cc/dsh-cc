# dsh-cc-writing: Mathematical Clarity, Evidence Taxonomy, and a Research-Email Profile

- Date: 2026-12-08
- Status: Proposed — round-8 review folded (three-seat blind review, eight rounds; round-8 verdicts: critic GO (2 residual P2s) / grok GO-WITH-CHANGES (3 P2s) / codex GO — **no new P0/P1 from any seat in rounds 8 or 7**; ledger in `docs/plans/2026-12-08-writing-review-ledger.md`); both documents GO at all three seats this round. Implementation next.
- Target: `packages/plugin/dsh-cc-writing` (optional marketplace plugin)
- Baseline: worktree `writing-protocol`, based on origin/main (`b84885ef`)
- Scope: extend the existing `academic` and `research` profiles with mathematical-clarity and evidence-taxonomy rules, and add a ninth profile `research-email`. The figure-discipline half of the source protocol is deliberately **not** in this change; it is recorded separately in `docs/plans/2026-12-08-writing-figure-discipline.md`.

## 1. Problem and goals

A scientific-writing and editing protocol circulating publicly (§9 records the source) states ten sections of discipline for research documents, experiment write-ups, papers, research notes, and correspondence with other researchers. Reviewed against the tree, roughly six of its ten sections are already carried by dsh-cc-writing in a form that is at least as executable as the protocol's own prose:

| Protocol section | Existing carrier |
| --- | --- |
| 1 — minimize reader cost | `review-rubric.md` categories `verbosity`, `ambiguity`, `order`, `paragraph-purpose` |
| 3 — question → evidence → answer, not a lab log | `research` rule `avoid-narrative-review` |
| 4 — evidence over narrative (partly) | `academic-claim-evidence-pairing`, `academic-hedge-protection`, `compare-evidence-strength`, rubric categories `unsupported-inference` / `scope` |
| 7 — avoid AI register | `natural-prose` profile; the tone linters used around this repository |
| 8 — respect the author's scientific decisions | language-editing meaning-preservation contract; rubric categories `citation-change` / `number-change` / `quote-change` |
| 10 — final editing pass | the workflow's own review → proposal → apply → check loop |

Three things are genuinely absent, and they are what this design adds:

1. **Mathematical clarity** (protocol §5). No profile in the tree says anything about notation, metric definitions, formula-versus-prose division, or the disambiguation of quantities that share a name. `academic` is the profile that carries a paper, and it has no mathematical rule at all.
2. **An explicit evidence taxonomy** (protocol §4). The tree asks that claim strength match evidence strength, but it never enumerates the kinds of claim. A four-kind separation (proved result / measured observation / interpretation / untested hypothesis) is decidable in a way that "match the strength" is not.
3. **A correspondence genre** (protocol §9). Eight profiles exist and none of them is a message. A research inquiry has obligations no article profile states: it must be readable in under a minute, it must ask a definite question, and it must resist the model's instinct to add context, politeness, and length.

Goals:

1. Add the missing discipline as **profile rules**, the existing extension seam, with no change to the workflow state machine (9 phases, 3 operations) and no new skill entry point.
2. Keep the standing promise that profiles are prompts, not gates: nothing added here becomes a mechanical pass/fail.
3. Move every synchronization surface (profile enum, contracts, the three public skill documents, bilingual README, i18n hash pins, test pins, marketplace description) in the same change.
4. Make the two new couplings mechanical rather than conventional: the profile-id enum and the profiles directory must be provably in agreement, and each new rule must be pinned by a test.

Non-goals:

- No new operation type, no new skill, no new workflow stage.
- No split of profile rules by language beyond the existing `applicableLanguages` field.
- No mechanical enforcement of any rule added here (§6, D5).
- No figure rule in this change; the figure program is a separate document and a separate owner (see `2026-12-08-writing-figure-discipline.md`).

## 2. Source findings and design mapping

### 2.1 The source protocol

Source: *Scientific Writing & Editing Protocol*, a public Zhihu essay by 虚无 (`zhuanlan.zhihu.com/p/2096577424561529120`), supplied in full in the session that commissioned this change. The essay carries a reprint notice requiring attribution for reproduction, so **every rule below is written in this repository's own words**; no sentence of the protocol is copied.

The protocol's own framing is what makes it usable here: it asks for reader cost to be minimized rather than word count, for figures to carry the scientific load, for narrative order to follow the reader's question rather than the researcher's exploration order, and for a stated evidence classification. Its §5 and §4 are the two sections whose content the tree does not already carry, and its §9 is the one genre the tree has no carrier for.

### 2.2 The overlap audit (what is already covered, and how the boundary is drawn)

The two additions that come nearest to existing rules are worth stating explicitly, because a reviewer should be able to see that the boundary was checked rather than assumed.

- **`academic-claim-evidence-pairing` vs the new claim-kind rule.** The existing rule is about *backing*: a non-trivial claim has a citation, data, or a formal argument, and its wording does not outrun that backing. The new rule is about *kind*: whether the reader can tell a proved result from a measured observation, from an interpretation of that observation, from an untested hypothesis. A text can satisfy the first while failing the second (an interpretation with a citation is still an interpretation).
- **`compare-evidence-strength` vs the taxonomy.** The existing rule asks that each source's strength be stated. The addition names the four kinds so that a strength can be classified, not just described; it is delivered as an **extension of that rule's instruction** (append the four kinds to the existing sentence), not as a new rule and not as a replacement — the existing sentence stays, because a case study and a controlled trial both land in "measured observation" while differing in force.
- **`academic-terminology-consistency` vs notation.** The existing rule covers names for concepts. A symbol is a name, so the notation obligation is delivered as an **extension** of that rule rather than as a separate rule.
- **`academic-hedge-protection` vs the taxonomy.** Hedge protection is a preservation rule (a hedge that disappears is a `meaning-change` finding). The taxonomy is a composition rule (which kind of claim is being made). They act at different stages and both stay.

Two instructions in the source protocol's §5 are not carried by any rule here and that is a stated choice, not an omission: "prefer mathematical objects the reader already knows" and "use a toy example when it builds intuition" are editorial judgments no reviewer can uphold against a draft (there is no decidable violation to cite, only a disagreement). Two more §5 obligations are deliberately narrower than the source: first-use definition is folded into the terminology rule (§5.1) rather than standing alone, and symbol-reuse is the same extension. Everything else in §4, §5 and §9 of the source has an instruction or an explicit fold recorded here.

### 2.3 What is not taken

Protocol §1, §3, §7, §8 and the first half of §10 are covered (table in §1) and are not restated. Protocol §2 and §6 are real gaps but need a capability the writing plugin does not have; §1 of the figure document explains why they are not carried by a prompt rule here.

## 3. Current state and extension seams (code anchors)

- **The profile-id enum** is the only closed set: `skills/writing-workflow/scripts/schema.lib.mjs:141-150`, currently eight ids. `brief.profile` is validated against it at `brief-run.lib.mjs:104` (`readEnum`), so an unknown id is rejected with `INVALID_INPUT` before any file is read. The profile loader hard-fails in both directions (§3 below). `init` verifies the enum; the `loadContext` commands verify the loader; `status` does neither — `commands.lib.mjs:162-174` sets the context `profile` to `null` unconditionally and, when brief validation fails, continues with a placeholder brief whose `profile` is `'technical'`, never rejecting the run. Three modules import the enum without using it in code (`plan-research.lib.mjs:15`, `review-proposal.lib.mjs:15`, `check-profile.lib.mjs:17`).
- **Profile loading is hard-fail in both directions**: an id outside the enum is rejected at `brief-run.lib.mjs:104`; an in-enum id whose file is missing fails the first `loadProfile` call with `INVALID_INPUT` (`state.lib.mjs:53-61` — the code comment calls a missing in-enum file "a broken install, not a soft null"). Only `init` is the admission check (it calls `validateBrief`); every command except `init` and `status` — `snapshot`, `record`, `apply`, `compare`, `restore`, `finalize`, `link` — goes through `loadContext` (`state.lib.mjs:37`, wired at `commands.lib.mjs:295-299`), re-validates the stored brief, and then calls `loadProfile`; `status` does neither (the previous bullet has the one-line account). What nothing asserts today is that `PROFILES`, `PROFILE_IDS` in the test, and the on-disk directory are the same three sets; that preventive invariant is added by this change (§6).
- **Profile schema**: `check-profile.lib.mjs` validates `{schemaVersion, id, description, applicableLanguages, rules:[{id,instruction,rationale,severity}], protectedTerms}` plus the optional `structure`; rule ids must be unique within a profile; `severity` is one of `advisory` / `required`.
- **Severity is a prompt signal, not a gate.** No script reads a profile rule's severity (`check-profile.lib.mjs` validates only that the word is one of `advisory`/`required`). Two prompt texts consult the flag today, and this change must not quietly amend either: `references/review-rubric.md:61-73` downgrades the `engineering-strategy` rules to advisory-grade *because those profile rules are `advisory`*; and `language-editing/SKILL.md:72-73` tells an editor that "a profile rule is advisory unless it is marked otherwise". Marking a rule `required` therefore changes how both a reviewer under the `research`/`research-email` rubric paragraph (§5.4) and an editor under `language-editing` treat it — more than a label, less than a gate. Rubric severity (`major`/`minor`) is what a review records per its category table; `mutation.lib.mjs:340-358` derives an open `major` finding into a `findings-present` editorial outcome (only when `missing` is empty; `finalize` then fails `REVIEW_INCOMPLETE` and the run stays `active`, it does **not** store `findings-present`).
- **Profile rules reach the model through the skill document**, not through a script: `article-writing/SKILL.md:16` and `language-editing/SKILL.md:17-18` already instruct the model to read `profiles/<id>.json`; `article-review` has a profile-selection row (`:40`) but **no** load-profile instruction, so this change adds one sentence there (§6 row 10) and only extends the list at `language-editing/SKILL.md:38` (no duplicate instruction). `report.lib.mjs:129` prints the profile id; no artifact inlines the rules.
- **Synchronization surfaces** for a profile change (enumerated by grep for an existing profile id, with two extra sweeps for genre prose that does not contain the hyphenated id — a hyphenated-id grep alone misses surfaces; the round-1 fold found three such misses): the enum `schema.lib.mjs:141-150`; `references/contracts.md:33` and its §6; `article-writing/SKILL.md:3` (frontmatter description — the discovery trigger), `:16` (the load-profile instruction), `:40` (routing row) and `:67-83` (the genre-prose paragraph); `article-review/SKILL.md:3` (frontmatter description) and `:40` + its load-profile sentence; `language-editing/SKILL.md:3` (frontmatter description) and `:38` (no new load sentence — `:17-18` already instructs it); `tests/package-shape.spec.ts:23-32` (`PROFILE_IDS`); `tests/contracts.spec.ts:230`; plugin `README.md:17-19,130` and `README.zh.md:16,113` (genre prose and count in both languages, one commit); `README.i18n.yaml` (blob-hash pin); `.claude-plugin/marketplace.json` description; and `packages/interaction/command-release-notes/src/release-notes.ts` (see next bullet).
- **Release notes are authored by release commits.** The `## 0.9.6 —` and `## 0.9.6-rc.3 —` section headings were both introduced by `chore(release)` commits, and the newest section belongs to an already-cut release. This change therefore does not edit `release-notes.ts`; the note is owed to the next version section, and §6 records that.

## 4. Decisions

**D1: extend `academic` and `research` instead of adding a "scientific" profile.** The protocol is a discipline for documents the tree already has genres for: a paper is `academic`, a review of sources is `research`. A ninth *document-type* profile would have to compete with both for the same drafts, and profile selection is already a judgment call for the author. Adding rules to the two profiles that own the drafts keeps the genre map stable. The protocol's §9 is different in kind — it is a message, not a document — and that is why it does get a profile.

**D2: no new skill, no new operation.** The `cc-plugin-loader` test pins the skill count at four (`packages/compat/cc-plugin-loader/tests/dsh-cc-writing.spec.ts:41`). A message is written through the existing `article-writing` skill and its `write` operation; an email has a body, a brief, and an audience like any other document.

**D3: severity follows the file's local convention; the rubric paragraph is what names category per obligation.** `academic` ships six rules, all `advisory`; `research` ships eight, seven of them `required`. This design does not harmonize the two. A profile rule's severity flag changes nothing by itself in the scripts; it is consumed by the two prompt texts named in §3 (`review-rubric.md:61-73`, `language-editing/SKILL.md:72-73`), and a reviewer grades a finding by the rubric's category table. Accordingly: (a) the six new `academic` rules are `advisory` because that is the file's convention — their violations are still gradeable as `major` through the categories §5.4 item 1 names; (b) the three new `research` rules and six of the seven `research-email` rules are `required` (`research-email-plain-close` stays `advisory`), which here means "a reviewer names the category and severity explicitly in the rubric paragraph §5.4 adds", not "a script blocks finalize". The honest consequence: an email that fails its genre the way §5.4 names can be recorded as a `major` finding, which in turn is what an open `major` already does in `mutation.lib.mjs:340-358` — `findings-present`, and finalize refuses until it is repaired. Nothing new is gated.

**D4: `research-email` declares no `structure` skeleton, and `brief.requiredQuestions` does not populate it.** The protocol's §9 gives the message a four-movement shape (observation, evidence, questions, close), but an email carries those movements as paragraphs, not as headings. The optional `structure` field is a heading-skeleton matcher (`outline.lib.mjs` matches H2 heading hints for presence and relative order), so a skeleton here would demand headings a message should not have. The shape is expressed as rules instead. `research-email` therefore joins the seven profiles that ship without `structure` (all except `engineering-strategy`). A review under this profile uses the brief's `requiredQuestions` for the user's review questions — the genre's obligations live in the rubric paragraph (§5.4), not in `requiredQuestions`, and an email plan answers `q1` by posing the inquiry. Under `write`, `init` against a body path that does not yet exist is fine (`replaceExisting` is false by default in `article-writing/SKILL.md:51` and the write branch only rejects an *existing* body, `commands.lib.mjs:60-63`) — but it stores **no snapshot** (`commands.lib.mjs:79-87,112`); the §7 probe names what the path actually stores and how the probe proceeds from there.

**D5: no new mechanical check.** Rules are prompts; the scripts continue to verify identity, structure, and preservation only. The mechanical additions in this change are tests (which pin the data), not runtime gates (which would change what a run can complete).

## 5. Specifications

Rule-encoding convention: one bullet is one entry in `rules`; the `instruction` is the bullet text; the `rationale` names the protocol section; `severity` per D3. Rule **ids follow each file's own existing convention**: `academic`, `engineering-strategy`, `technical-essay` and `natural-prose` use `<profile>-`-prefixed ids; `research`, `technical`, `technical-ste` and `opinion` use bare ids (`compare-evidence-strength`, `answer-early`, …). The three new `research` rules are bare for that reason; the one rule this design *extends* keeps its existing id and every sentence already in it. Extended-rule bullets print the full resulting instruction, never an ellipsis.

### 5.1 `academic` — six new rules, one extended

Current state: six rules (`academic-paper-skeleton`, `academic-claim-evidence-pairing`, `academic-hedge-protection`, `academic-terminology-consistency`, `academic-citation-discipline`, `academic-tense-and-voice`), all `advisory`, no `structure`.

Extended:

- `academic-terminology-consistency` — full resulting instruction: "One concept, one name throughout; synonymous paraphrase appears only at first definition. A quantity that has a symbol keeps that symbol; one quantity never carries two symbols, and one symbol never carries two quantities. Every important quantity or symbol is defined at first use."

New (all `advisory`, per D3):

| id | instruction | rationale |
| --- | --- | --- |
| `academic-metric-definition` | A metric that admits more than one reading is given its full formula where it first appears, not only its name. | two readers can compute two different numbers from one metric name (§5) |
| `academic-formula-prose-division` | Let a formula carry the quantity and one sentence of plain prose carry what it means; do not restate the formula in words, and do not leave the formula without that one sentence. | mechanical restatement is length without information; silence is a formula the reader must reverse-engineer (§5) |
| `academic-quantity-object-named` | When several quantities of the same kind are in play, name the object each number belongs to (e.g. a parameter update, a gradient evaluation point, an evaluation point, or the reported loss). | a number whose object is unstated cannot be reproduced (§5) |
| `academic-assumption-scope` | State the assumptions a result depends on, and mark a conclusion that holds only under them. | an unstated assumption turns a scoped result into an overclaim (§5) |
| `academic-claim-kind-legible` | Keep four claim kinds distinguishable in the wording: a proved result, a measured observation, an interpretation of that observation, and an untested hypothesis. Never write a plausible explanation as an established mechanism. When the evidence settles nothing, the text says so. | an unexplained observation must not be written as an established mechanism; a stated gap costs the reader less than an invented conclusion (§4) |
| `academic-transfer-stated` | When a conclusion is drawn from a specific model, scale, batch size or training regime, name that regime in the sentence that states the conclusion. | a mechanism found at one scale that is published as if it held at every scale is a silent scope claim (§4) |

Result: 12 rules, all `advisory`, `applicableLanguages: ["zh","en"]`, no `structure`.

### 5.2 `research` — three new rules, one extended

Current state: eight rules, seven `required` (ids are bare, per the file's convention).

Extended:

- `compare-evidence-strength` — full resulting instruction: "State the evidence strength that each cited source carries, and label the kind of claim it is: a proved result, a measured observation, an interpretation, or an untested hypothesis."

New (all `required`, bare ids per the file's convention):

| id | instruction | rationale |
| --- | --- | --- |
| `effect-size-and-variation` | Report each improvement with its magnitude and its variation (error bars, seeds, or repeats); when a source gives neither, write "variation unstated" rather than inventing a number. | an improvement inside the noise is not an improvement; a missing error bar must not be manufactured (§4) |
| `comparison-conditions` | State what the comparison held fixed — baseline tuning, budget, scale, data, training length — and whether counterexamples were sought; say "unstated" where the source does not. | an improvement whose controls are unknown cannot be attributed (§4) |
| `source-claim-limit` | A source's own claim that a method or configuration is best is that source's claim, not evidence: report the comparison and the margin behind it, or mark it as the source's assertion. | an author's statement of efficacy is not an isolated mechanism (§4) |

Result: 11 rules, bare ids throughout, `applicableLanguages: ["zh","en"]`, no `structure`.

### 5.3 `research-email` — new profile (the ninth)

Position: a short inquiry to another researcher. The reader is a stranger with no obligation to read past the first paragraph, so the genre's cost budget is an order of magnitude tighter than any document profile's.

- `id`: `research-email`
- `description`: "A short research inquiry to another researcher in Chinese or English. Lead with the question, give the minimum evidence that makes it answerable, and ask one or two definite questions."
- `applicableLanguages`: `["zh","en"]`
- `protectedTerms`: `[]`
- `structure`: none (D4)

| id | instruction | rationale | severity |
| --- | --- | --- | --- |
| `research-email-question-first` | Open by stating what was observed and what is being asked. No self-introduction, no summary of the recipient's paper, and no pleasantries before the question. | a stranger with no duty to read pays the cost in the first paragraph (§9) | required |
| `research-email-minimum-evidence` | Give the setting, the measured difference, and the trend over the horizon — only what a reader needs to understand the question. One key figure is allowed if it is present in the email itself; a set of figures or an external dashboard link is not. | a question without its evidence cannot be answered; a barrage of artifacts cannot be read inside the recipient's 30–60-second window (§9) | required |
| `research-email-answerable-questions` | Ask one or two questions with definite answers, preferring what the recipient has but has not published: the same observation, an unpublished ablation or negative result, or the change that survived a controlled comparison. Do not ask what the recipient thinks in general, and do not ask them to debug a whole system. | an open "thoughts?" invites an essay; a whole-system debug invites nothing (§9) | required |
| `research-email-length-budget` | Hold English to at most ~250 words, with no floor (a complete 90-word email is fine). When more material is needed, put it in one figure or a short attachment rather than the body. | the recipient's 30–60 seconds is the budget (§9) | required |
| `research-email-configuration-differences` | State any configuration difference that could change how the comparison is read. | an unnamed difference can invert the comparison's reading (§9) | required |
| `research-email-paragraph-order` | Follow the four movements: observation and question first, then the minimum evidence, then the definite questions, then the plain close. | the inquiry's cost budget is paid in the first paragraph; the source protocol's four movements are how it is kept (§9) | required |
| `research-email-plain-close` | Close in one or two plain sentences: thanks, then stop. No praise of the work, no repeated apology, no ceremony. | ceremony is cost with no information (§9) | advisory |

Seven rules, six `required` and one `advisory`.

The two rules that mention a figure (`research-email-minimum-evidence`, `research-email-length-budget`) are composition constraints — how many images, inline versus linked — not figure-authoring rules (axes, captions, encodings), which remain exclusively owned by the figure document. They also deliberately do not use the word "self-contained", which the figure program will define when it lands.

### 5.4 `references/review-rubric.md`

Rules the model never routes into a review are inert. Three additions:

1. Extend the `academic` paragraph (currently hedging only) with the mapping: a metric with two readings is `ambiguity`; an unstated assumption or an unnamed quantity is `missing-premise`; an interpretation written as an established fact is `unsupported-inference`; a conclusion whose regime is unnamed is `unsupported-inference` by strength drift; a formula restated in words is `verbosity`. The first four sit in rubric categories whose stock grading is already `major`-eligible (`review-rubric.md:80-85`); for `verbosity`, whose stock grade is `minor`, the paragraph adds the same sentence the email paragraph gets: a genre defect in this shape may be graded `major`. `academic-formula-prose-division` has a second half beyond the restatement — a formula that carries **no** meaning sentence is also a defect; that half is `missing-premise` ("a step needs a stated premise that the text omits"), matching its rationale's "silence is a formula the reader must reverse-engineer". For the `research` profile the same paragraph gains three labels: a missing magnitude-or-variation, a missing fixed control, or an unstated counterexample search is `missing-premise`; a source's efficacy claim written as if it were evidence, or a variation number invented to fill a gap, is `unsupported-inference`.
2. Add a `research-email` paragraph. A reviewer under this profile must not add context, pleasantries, or hedging *for its own sake*, because that is precisely the defect the genre exists to prevent; the minimum context or hedge that is required for accuracy, evidence calibration, or an answerable question is not a violation to protect. A recorded finding needs a `category` from the closed `CATEGORIES` enum (`schema.lib.mjs:166-183`, `review-proposal.lib.mjs:121`) — no new id is added by this change, so every violation has to land under one of the stock ids. Five of the seven rules map to stock-gloss categories — question-not-first and wrong movement order are `order` ("a passage needs material that appears later"); a missing setting, measured difference, trend, or configuration difference is `missing-premise` ("a step needs a stated premise that the text omits"); pleasantries are `verbosity` ("words or clauses add no information a reader needs"). Four `required` clauses get an explicit stipulated-gloss sentence each, because a stock gloss does not cover them and an id must be named for each: the length cap is `verbosity`, stipulated to cover a genre-breaking body beyond a courtesy paragraph ("a body that outruns the reader's budget adds labor without information"); the whole-system request is `scope`, stipulated as "the ask outruns what the message's evidence can carry" (an extension of the table's reading "a claim covers more … than the source", `review-rubric.md:14`); a question with no definite answer is `paragraph-purpose`, stipulated as "a paragraph whose question cannot be answered has no job the reply can complete"; and any figure shape the rule at `:143` forbids — a **set** of figures (even when present in the email), or a single external/dashboard link that is **not** present in the email itself — is `verbosity`, stipulated as "evidence that cannot be digested inside the 30–60-second budget adds no usable information". The two `verbosity` stipulations share one id: **pleasantry wording that leaves the question in place** is ordinary `verbosity` (stock `minor`, `review-rubric.md:87-88`); a **question buried under courtesy** is the question-not-first case and is `order`, not `verbosity`; a genre-breaking length or a banned figure shape is `verbosity` with the explicit `major` sentence (whose wording is given in the previous clause). Grading stays the reviewer's judgment; nothing is newly gated.
3. Amend `language-editing/SKILL.md:72-73` with one scoped sentence so the two severity consumers stay coherent without silent amendment: "Under `research-email`, the six `required` rules are the floor — their violations are not overwritten as stylistic preferences." Add one load-profile sentence to `article-review/SKILL.md` (§6 row 10).

## 6. Synchronization surfaces (the complete change list)

| # | Surface | Change |
| --- | --- | --- |
| 1 | `profiles/academic.json` | extend 1 rule, add 6 |
| 2 | `profiles/research.json` | extend 1 rule, add 3 |
| 3 | `profiles/research-email.json` | new file, 7 rules |
| 4 | `scripts/schema.lib.mjs:141-150` | `PROFILES` gains `research-email` |
| 5 | `references/contracts.md:33` | `brief.profile` enum gains `research-email` (and its §6 prose if it lists ids) |
| 6 | `references/review-rubric.md` | §5.4 items 1, 2 |
| 7 | `article-writing/SKILL.md:3` | frontmatter description gains the correspondence genre (the discovery trigger: an email is not "an article") |
| 8 | `article-writing/SKILL.md:40` | routing row gains `research-email`, described as a short inquiry rather than a document |
| 9 | `article-writing/SKILL.md:67-83` | genre-prose paragraph gains the same sentence |
| 10 | `article-review/SKILL.md:3,40` | frontmatter description gains the correspondence genre (same discovery line as row 7); profile list gains `research-email` — the subject line of `:40` is reworded to "the closest profile for the draft under review", since `research-email` carries a message; add the load-profile sentence (§5.4 item 3) |
| 11 | `language-editing/SKILL.md:3,38` | frontmatter description gains the correspondence genre; profile list gains `research-email`; the existing load instruction at `:17-18` stays; `SKILL.md:72-73` gains one scoped sentence (§5.4 item 3) |
| 12 | `tests/package-shape.spec.ts` | `PROFILE_IDS` gains the id; add the enum↔directory↔test three-way equality invariant; pin the new rule ids and severities |
| 13 | `tests/contracts.spec.ts:230` | extend the profile-driven loop if the new rules need a case |
| 14 | plugin `README.md:17-19,130`, `README.zh.md:16,113` | eight → nine profiles; genre prose in both languages, one commit |
| 15 | `README.i18n.yaml` | re-record both blob hashes with `node scripts/check-readme.mjs --write` (root `check:readme` is `check-readme.mjs && marketplace.test.mjs`; `--write` belongs to the first command, not the pair) |
| 16 | `.claude-plugin/marketplace.json` | description gains the correspondence genre |
| 17 | `command-release-notes/src/release-notes.ts` | **not** edited — the newest section belongs to a cut release (§3); the note is owed to the next version section |

## 7. Verification plan

Behavior named, driver, and the observable result that counts as pass:

1. **The new rule data is what the design says.** Driver: the package test suite (`packages/plugin/dsh-cc-writing/tests/`). Pass: green, with the new assertions failing if a rule id, its severity, or the enum↔directory agreement regresses.
2. **A ninth profile is reachable end to end.** Driver: the same suite plus a live CLI probe in a scratch workspace. `writing.mjs` takes `<command> --workspace <root> --input <json-file>` over `COMMANDS` = `init|snapshot|record|apply|compare|restore|status|finalize|link` (`commands.lib.mjs:289`) — the profile id is `brief.profile` inside the input JSON, not a flag, and `record` reads `artifact.kind` from the input JSON. `brief` also carries a **fresh UUID v4 `runId`** (`schema.lib.mjs`'s `readUuid` rejects a hand-typed id; `commands.lib.mjs:58` rejects a rerun of the same one), as `tests/workflow-fixtures.ts:60-83`'s `brief()` builder produces (`runId` from `randomUUID()` at `:64`) (a top-level `{brief, replaceExisting}` where `brief` carries `schemaVersion`, `kind`, `runId`, `operation`, `question`, `audience`, `language`, `bodyPath`, `companionPath` as a non-root relative path, `profile`, `targetLength`, `requiredQuestions` with at least `q1`, `sourceScope`, `evidenceMode`, `allowBodyChanges`, `repairRounds`, `protectedTerms`, `styleOverrides`, `defaultsApplied`); the input file must live inside the workspace or `resolveInputFile` rejects it as `PATH_OUTSIDE_WORKSPACE`. Run `init` with `operation: "write"` and `brief.profile: "research-email"` against a body path that does **not** exist: it is legal (`replaceExisting` is false by default in `article-writing/SKILL.md:51` and the write branch rejects only an *existing* body, `commands.lib.mjs:60-63`) and it verifies the enum, but it stores **no snapshot** — `bodyHash` stays `null`, `acceptedBodyHash` is set to `EMPTY_HASH` (`commands.lib.mjs:79-87`, `files.lib.mjs`), and nothing lands in `snapshots/` (`:112`). This first half proves the enum accepts the id. Then write a body at that path and run `snapshot` (`commands.lib.mjs:140-143` reads bytes; a missing file would fail), which loads the profile through `loadContext` and returns an explicit `hash`. Finally `compare` with `beforeHash` = `afterHash` = the hash `snapshot` returned, a zero-edit mechanical compare (`semanticStatus: 'not-run'`). Pass: all three exit 0, `compare`'s result carries `profile === "research-email"` (`mutation.lib.mjs:232`) and `mechanicalStatus === "clean"`. This exact sequence was dry-ran against the repo tree with the existing `technical` profile in a scratch workspace before this design was pinned: `init` exit 0 with empty `snapshots/`, `snapshot` exit 0 returning an explicit hash, `compare` exit 0 with `profile: "technical"`, `mechanicalStatus: "clean"`, `semanticStatus: "not-run"` — the sequence is profile-independent; it proves the `research-email` id is accepted once the enum and file are added (test 1 pins the data).
3. **The public skill surface is unchanged.** Driver: `packages/compat/cc-plugin-loader/tests/dsh-cc-writing.spec.ts`. Pass: 4 skills loaded, 0 failed (the pin is deliberate: this change adds a profile, not a skill).
4. **No synchronization surface was missed.** Driver: repo gates (`pnpm check:readme`, the capability/parity and marketplace checks, and the pre-commit battery). Pass: all exit 0 with the re-recorded i18n hashes.
5. **What this cannot show.** No mechanical check can establish that the model obeys a new rule. Rules reach the model as prompt text (§3), so the claim this change can support is "the rule is shipped, schema-valid, reachable, and pinned", not "runs now write differently". Per the repository's config-is-prompt rule, the behavioral claim is stated in the commit message and observed in a later real session; the design records that limit rather than implying more.

## 8. Risks

- **Density.** `academic` goes to 12 rules, `research` to 11. Rules are read from the profile file the run selected, so the cost is paid only by runs using that profile, but a profile long enough to be skimmed is a profile that is not read. If a reviewer judges either too dense, the weakest rule in each is the first candidate to drop: `academic-transfer-stated` (its core is already in `academic-assumption-scope`) and, for `research`, `source-claim-limit` (the reviewer can adopt a source's claim without it, though with less of a named barrier).
- **Severity reading.** D3 keeps two conventions in one plugin, but it now states one principle (a rubric paragraph names the category and severity; the flag does not). If a reviewer prefers uniformity, the cheapest harmonization is to demote the new `required` rules to `advisory` and rely on the category table alone — at the cost of losing the explicit §5.4 paragraph that names category per obligation.
- **Genre collision.** `research-email` overlaps `natural-prose` (plain register) and `technical` (a report to a peer). The boundary claimed here is the *audience obligation* (a stranger with no duty to read) and the length cap; if a reviewer can show a draft where the routing is genuinely ambiguous, the description is what must change.
- **Author intent.** Protocol §8 reserves scientific judgment to the researcher. Nothing added here makes a judgment for the author; the rules constrain how a stated judgment is worded, and one of them (`source-claim-limit`) exists to stop a reviewer from adopting a source's claim as a fact.

## 9. Provenance

- Design precedent for the profile extension mechanism and for this document's shape: `docs/plans/2026-11-19-writing-genre-expansion.md` (PR #440), in particular its §5 rule-encoding convention and its enumeration of synchronization surfaces.
- Source protocol: *Scientific Writing & Editing Protocol*, Zhihu essay by 虚无, `zhuanlan.zhihu.com/p/2096577424561529120`; restated here in the repository's own words (the essay's notice requires attribution for reproduction, and no text is copied).
- The figure-discipline half of the protocol is scoped out to `docs/plans/2026-12-08-writing-figure-discipline.md`.
