# Writing Figure Discipline: Authoring Rules and a Render-Verify Loop

- Date: 2026-12-08
- Status: Proposed — scoping document for a deferred program, round-1 review folded (three-seat blind review at v1 hashes; fold ledger in `docs/plans/2026-12-08-writing-review-ledger.md`). **Nothing in this change implements it.**
- Target: undecided by design (§4 states the decision the implementer must make first). No package in the tree owns this today.
- Baseline: worktree `writing-protocol`, based on origin/main (`b84885ef`)
- Scope: define the gap between the figure discipline a scientific-writing protocol asks for and what dsh-cc carries today, split it into the half that fits the writing plugin's prompt surface and the half that needs an execution environment, and record the decisions that must be settled before either half is implemented.
- Related: `docs/plans/2026-12-08-writing-protocol-profiles.md` (the companion change that does ship)

## 1. Why this is a separate document

The source protocol has two sections about figures. §2 asks that a figure carry the scientific argument rather than illustrate text that already carries it: one clear insight per figure, self-contained, comparable objects encoded consistently, captions limited to what the reader cannot see in the figure. §6 asks for a loop around every important figure: state the insight, implement it reproducibly, render it, inspect the render, verify the mathematics, revise, and treat the three layers — mathematical correctness, visual correctness, communication effectiveness — as separate, since running plotting code satisfies none of them.

The first is authoring discipline, which a prompt rule can state. The second is a process whose mechanical half needs an execution environment that renders an artifact and inspects the result.

The reason to keep this out of the companion change is scope honesty, not cost. `packages/plugin/dsh-cc-writing` ships profiles and scripts that validate Markdown artifacts: identity, structure, meaning preservation. A prompt rule for the authoring half could ship in a profile on its own merits (the companion change already ships judgment obligations without script verdicts); what this document defers is the **process**: a render–inspect loop needs a figure format the workflow can address, an artifact contract for the rendered output, and an owner for the inspection step (§3.2). None of those exists today, and a profile rule that names them would be a rule about machinery that has not been decided.

## 2. Current state

Figure discipline is **unowned**, not merely thin. Nothing in the tree is responsible for it:

- The only figure rule anywhere is advisory, inside one profile: `technical-essay-figure-discipline` — "Every figure is referenced in the body (\"see Figure N\") and has a self-contained caption — legible even when screenshotted alone." It was added by the genre-expansion change (`docs/plans/2026-11-19-writing-genre-expansion.md:110`) as one bullet among five for that profile. No other profile mentions figures; `academic` and `research` — the two profiles whose drafts are most likely to contain figures — say nothing about them.
- The word "render" appears in an adjacent plan and means something else entirely. `docs/plans/2026-11-15-vwa-autonomous-render-pipeline.md` renders a *deliverable* by stripping citation markers from the draft (`render.ts`; the deliverable is the rendered bytes hashed at bind time). Its verify loop classifies `current` / `STALE_RENDER` / `INPUT_CHANGED` over those bytes. It is byte-level rendering and provenance, not figure production; neither it nor its companion anchors document mentions figures, captions, axes, or legends at all.
- The pipeline plan's explicit non-goals list no figure item, so figures are not deferred there either. They were never in scope.

Consequences worth naming, because they bound the program:

1. A draft under most profiles today can contain a figure that is unreferenced, unexplained, illegible when viewed alone, inconsistently colored against a sibling figure, or missing units — and the **scripts** pass, because they verify the Markdown and the numbers, not the picture (`technical-essay` is the one exception: its advisory rule already asks the **reviewer** for a body reference and a self-contained caption, but nothing makes that a check). Nothing in the workflow mechanically requires the picture at all.
2. Nothing in the tree produces a figure. The workflow manages a Markdown body; whether a figure is a PNG committed beside it, a fenced plotting script, or an external link is undefined.

## 3. The split

### 3.1 Part one: authoring rules (fits the writing plugin)

Translatable into profile rules, at low cost — each is conditional on the figure the draft actually has (a one-series plot needs no legend; a dimensionless quantity needs no unit; a diagram needs no axis):

- **One insight per figure**, statable in a sentence; a figure with no single statable takeaway is doing more than one job, and the fix is to split it, not to caption harder.
- **Self-contained**: whatever axis labels, units, or legends *the figure type calls for* are present, the comparison is named with the difference that matters, and a reader who sees only the figure and its caption learns what it showed.
- **Caption division of labor**: the figure carries the trend; the caption carries what the reader needs but cannot see in the figure (setting, n, what was varied); the body does not narrate the trend the figure already shows.
- **Cross-figure encoding consistency**: where two or more figures show the same object, that object keeps the same color across them; comparable figures share axis ranges, units, and metric definitions; figures that are meant to be compared sit side by side.
- **No figure that adds nothing**: a figure with no independent information gain is deleted, not captioned.

A middle tier is mechanically checkable **today**, from the Markdown the workflow already validates, with no figure-format decision: every figure is referenced in the body, a caption line exists beneath each image, and one figure carries one caption. Half of the existing `technical-essay-figure-discipline` rule is precisely this.

The open problem here is not the rules, it is their placement. The profile schema has a flat `rules` array per profile and no inheritance mechanism, so a figure-discipline block has to be either (a) duplicated into every profile that can carry a figure, (b) introduced as a shared field through a schema change (a `figureRules` field, or a rule `includes` mechanism) — which moves `validateProfile` in `check-profile.lib.mjs` and the test pins (`package-shape.spec.ts`), **not** the outline matcher in `outline.lib.mjs`, which only matches H2 skeletons — or (c) left where it is and extended only in `technical-essay`. This design does not choose: (a) trades duplication for schema stability, (b) trades a schema change for single ownership, and (c) is the do-nothing option that leaves `academic` and `research` uncovered. The choice is the implementer's first decision.

### 3.2 Part two: the render-verify loop (does not fit the plugin)

The loop needs capabilities the writing plugin does not have and should not pretend to have:

1. **A figure specification pinned to its data**, so that the figure is reproducible rather than a picture of unknown provenance.
2. **A render step** with an execution environment (a plotting runtime, or a renderer for the figure source).
3. **An inspection step** over the rendered image.
4. **A revision step** that closes back to the render.

What the inspection can check mechanically, and what it cannot, must be stated before the loop is promised rather than after. Three tiers, not two:

- **Mechanically checkable from the Markdown today** (§3.1 middle tier): every figure referenced, caption present, one caption per figure.
- **Mechanically checkable once a figure format is chosen**: axis labels and units present, legend present **when more than one series is encoded**, swatch contrast above a threshold, no colliding text boxes, no clipped labels, minimum rendered text size — and, given data pinned to the figure source, the data-to-mark fidelity (the plotted marks match what the data produced) plus cross-figure checks (same object → same color; comparable figures → same axis limits and units). Passing these predicates certifies **those predicates**, not correctness or legibility as a whole.
- **Not mechanically checkable**: whether the figure misleads, whether a projection or emphasis choice creates a false impression, whether the figure actually carries the claimed insight, and whether the whole is legible rather than a sum of legible parts. These are visual and mathematical judgments. Any design that claims a machine verdict for them is overstating; the honest shape is a checklist a model or a human works through, with the first two tiers reported as facts and this tier reported as judgment.
- A related honesty constraint follows from the plugin's existing contract: a reviewer's "mechanical equality does not establish semantic equality" (`review-rubric.md:129`) and "a model judgment cannot set a VWA grade" (`:135`). The same restraint applies here — an inspection cannot certify that a figure is *correct*, only that named properties hold.

Two further decisions the implementer must make before any code:

1. **Owner and carrier.** Candidates already visible in the tree: extend the render pipeline that already renders deliverables (it has the bind-time machinery but no notion of a figure), follow the pattern of a separate domain plugin that ships its own tooling and skills, or put the checklist in the writing plugin and leave execution to whatever environment the author uses. The choice determines whether the program ships prompt discipline, executable tooling, or both.
2. **Where a figure and its rendered artifact live in a run.** The workflow's run directory, artifact contracts, and identity rules are specified for Markdown bodies; a binary or generated figure has no contract today.

## 4. Non-goals

- No implementation in this change, and no rule added to any profile by this change.
- No change to `technical-essay-figure-discipline`; it stays as it is, and it remains the only figure rule in the tree until a later change says otherwise.
- No claim that the writing plugin can verify a figure. The split in §3 exists to prevent exactly that claim.
- No figure authoring for non-figure artifacts (tables, diagrams embedded in prose) until the figure case is settled.

## 5. What would make this ready to implement

In the order the implementer needs them:

1. A named owner (§3.2 decision 1).
2. A figure format and lifetime decision: what a figure is in a run, and where its rendered artifact lives (§3.2 decision 2).
3. The placement decision for the authoring rules (§3.1), including whether the three-tier boundary in §3.2 is accepted as the one the implementer works to.
4. A stated boundary between mechanical checks and judgment, recorded in the design rather than discovered during implementation (§3.2) — this document's three-tier list is the current candidate, and amending it is itself a finding to bring back.
5. A verification plan in the repository's form: the behavior named, how it is driven, and the observable result that counts as pass. For part two this must include what it means for an inspection to *fail*, since a loop whose failure condition is undefined cannot be verified.

Until those exist, this document's value is that the gap is recorded, the open decisions are named, and no owner is assigned — so no later change can quietly claim the writing plugin already handles figures.
