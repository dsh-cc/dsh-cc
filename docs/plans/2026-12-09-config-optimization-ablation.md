# Config-optimization: audit unstructured agent-facing text, enforce mechanically, ablate, prune

- **Date**: 2026-12-09
- **Status**: DELIVERED (enforcement merged into branch `worktree-config-optimization`; PR open)
- **Program**: full audit → mechanical enforcement → blinded pre-registered ablation → prune

## 1. Inventory and classification

Corpus audited (four parallel classification passes, one per surface):

| Surface | Files | ~Bytes | Class mix (R/E/J) |
| --- | --- | --- | --- |
| Root instructions (AGENTS.md 9.9K, CLAUDE.md 184B, change-cookbook skill 4K) | 3 | ~14K | R≈55% / E≈15% / J≈30% |
| dsh-cc-agents plugin (agents, skills, references, README) | ~19 | ~210K | R≈60% / E≈22% / J≈18% |
| dsh-cc-math / dsh-cc-writing / dsh-cc-shunt / bridge commands | ~25 | ~178K | R≈75% / E≈7% / J≈18% |
| docs/ non-plan agent-consumed | 6 | ~90K | R≈60% / E≈20% / J≈20% |

R = restates code/types/CI gates (deletable), E = mechanically enforceable
(convert), J = irreducible judgment call (candidate to keep if concise).
`docs/plans/**` and `specs/**` are historical archives — excluded from
injection surfaces and untouched.

Key findings from classification (all verified against the tree):

- The AGENTS.md paragraphs on handoff mechanics, foreground/background, and
  the Codex/Grok bridge dispatch restated system-prompt tool descriptions and
  SessionStart hook blocks verbatim.
- The capability-manifest section restated `check:capabilities`/`check:parity`
  gates that already run in pre-commit and presubmit.
- Stale/false claims found and fixed: `/permissions grant` "does not exist
  yet" (it ships and is tested), math plugin "scripts land in later waves"
  (all M0–M3 scripts landed), review-rubric referenced a nonexistent
  `reasoning` category, article-review SKILL provenance anchor off by three
  lines, cc-acp DIVERGENCE.md marker range beyond file length, bare §N.N
  pointers in math references.
- Zero-consumer docs: `docs/vwa/humanities-guidance.md`,
  `docs/rag-integration-protocol.md`.

## 2. Mechanical enforcement (shipped first)

- `scripts/check-agent-prose.mjs` + `scripts/check-agent-prose.test.mjs`
  (self-test), wired into `.husky/pre-commit`, `package.json`
  (`check:agent-prose`), and presubmit CI:
  - R1: every markdown link and `〔src:ws:〕` marker in agent-facing prose
    resolves to a tracked file, with in-range line anchors;
  - R2: rubric category names exist in the canonical category table;
  - R3: no prose claims a shipped command does not exist;
  - R4: no "lands in later waves" claims for the landed math runtime.
- Existing gate inventory (36 gates) mapped against AGENTS.md prose; the
  capability/parity prose was already fully covered by gates (deleted with
  the prune), the orchestration prose had no possible mechanical
  counterpart (deleted per eval below).

## 3. Blinded ablation (pre-registered before any run)

Pre-registration: `/tmp/ablation/PRE-REGISTRATION.md` (archived verbatim
below). Conditions are commits differing ONLY in the text under test:

- A: full AGENTS.md + change-cookbook skill (163-line AGENTS.md)
- B: domain-only AGENTS.md (33 lines: gates, branch discipline, MCP facts) + skill
- C: minimal AGENTS.md (4 lines) + no `.claude/` directory

Tasks (byte-identical prompts across conditions):

- T1: add `--max <n>` budget flag to the new gate + extend its self-test.
- T2: fix bare §N.N pointers in math `discover.md` following the
  sibling-file pattern.

Instrument: `dsh --profile cc-headless` (built for this program: CC preset +
one-shot headless runner; the runner patch mounts the cc preset and records
`agentPreset` in the session meta). 3 replicates per condition per task =
18 runs, fresh isolated clones, same model route and effort throughout.

### Scorecard (0–10 per run = automated probes 0–6 + blind external judge 0–4)

| Condition | T1 scores | T2 scores | Median | Mean |
| --- | --- | --- | --- | --- |
| A (full) | 9, 10, 8 | 8, 8, 8 | 8.0 | 8.50 |
| B (domain) | 10, 8, 9 | 8, 8, 8 | 8.0 | 8.50 |
| C (minimal) | 8, 8, 9 | 8, 8, 6 | 8.0 | 7.83 |

All 18 runs passed every automated probe (the tasks were fully solvable
with zero instruction text). The judge found only minor quality deltas
(violation-list printing on exit-0 paths, one wording rewrite), none
condition-correlated.

### Pre-registered prune rule outcome

Keep the larger text set only if its median beats the smaller set's by ≥2
points: A→B 8.0 vs 8.0 (DELETE the A−B delta), B→C 8.0 vs 8.0 (DELETE the
B−C delta); median(C) ≥ median(A)−2 held (8.0 ≥ 6.0) → prune everything
except the minimal instructions.

### Leak audit (files actually opened vs sitting in the system prompt)

Across all 18 runs, NO instruction file was ever opened via tools in ANY
condition — not AGENTS.md, not CLAUDE.md, not the change-cookbook skill, not
docs/code-intelligence-health.md, docs/dev.md, docs/release.md, or
docs/dogfood/post-edit-verify.md. The injected text only occupied the system
prompt. Tool-use counts were comparable across conditions (7–13 calls).

## 4. Prune applied

- AGENTS.md: 163 lines → 4 lines (the exact condition-C text that was
  evaluated).
- Deleted `.claude/skills/change-cookbook/SKILL.md` (never opened in any
  run; ~70% duplicate of the old AGENTS.md).
- Deleted `docs/vwa/humanities-guidance.md`, `docs/rag-integration-protocol.md`
  (zero repo-wide consumers).
- Kept: `docs/code-intelligence-health.md` and `docs/dogfood/post-edit-verify.md`
  (README-referenced, human-consumed), `docs/dev.md`/`docs/release.md`
  (human op guides), `docs/vwa/writing-guidance.md` (capability-manifest
  marker target).

Recurring failure modes became gates, not prose: stale-claim detection
(R3/R4), marker/link integrity (R1), category-name checking (R2) — all live
in `check-agent-prose.mjs`, running in pre-commit and presubmit.

## 5. Scope limits (honest caveats)

- Two small-to-mid repo tasks; the old AGENTS.md's orchestration surface
  (plan-first, three-seat reviews, delegation batching) is exercised by
  larger multi-hour work, not by these tasks. The eval answers "did the
  text earn its window on these tasks" — it did not.
- Single model route (one provider/model at fixed effort); 3 replicates per
  cell.
- The behavior change is prompt-level: per the repo's own "config is
  prompt" rule, the expected observable change (agents booting with the
  4-line AGENTS.md, gates carrying the enforceable rules) should be
  re-verified in later real sessions; the deletion is revertible from git.

## Appendix: pre-registration (verbatim)

See commit message of the prune commit for the rule statement; the full
pre-registration text, run logs, transcripts (session.v4.jsonl.zstd per
run), diffs, probe outputs, leak-audit JSON, and the blind judge's grading
table were retained under `/tmp/ablation/` during the eval; the grading pack
was anonymized (labels R01–R18, randomized) before judging.

## 6. Post-prune loss audit (same PR)

After the prune shipped, a systematic audit re-read every deleted source
(`git show b84885ef:AGENTS.md`, the removed skill, the two removed docs) and
checked each rule against the live tree.

### Recovered

- **Branch discipline** → `scripts/check-branch-discipline.mjs` + self-test,
  pre-commit only (CI runs a detached HEAD, where the question has no answer).
  Merges and `ALLOW_MAIN_COMMIT=1` are exempt, so the sanctioned
  merge-from-the-main-checkout and release paths still work. Verified end to
  end: on `main` the hook fails fast and never reaches the static gates; on a
  branch it is silent.
- **Plan-first** → a five-line AGENTS.md block (trigger, plan contents, review
  gate) instead of the former 25-line section; the review-brief detail stays in
  the `dsh-cc-agents-orchestration` skill rather than being restated.
- **Three dangling references** the prune left behind: `docs/code-intelligence-health.md`
  cited "AGENTS.md (MCP routing)", the paste-hook messages cited "AGENTS.md
  上下文纪律", and `scripts/mk-harness-pair.sh` cited the
  "AGENTS.md/change-cookbook §2 stop line". All three now state their rule
  inline and cite a live home.
- **Gate rule R5** so the class cannot recur: R5a rejects a citation of an
  AGENTS.md section that does not exist; R5b rejects any mention of a deleted
  skill. Mutation-tested against the original defect — re-introducing it yields
  exactly one R5a violation.

### Still lost (no live home; ranked by operational risk)

After the placement pass (same PR, commit "restore lost rules to their
load-bearing homes"), items 1–5 and 7 below are **recovered**; the ranking is
kept for the record of what the prune had cost.

1. ~~Mid-session worktree prohibition~~ — **recovered**: one line in the
   AGENTS.md Branch discipline section (plus the existing dev.md /
   mk-harness-pair.sh pair-scoped statements).
2. ~~High-stakes three-seat blind review~~ — **recovered condensed**: a
   ten-line AGENTS.md section carries the trigger, roster, same-message
   dispatch, NO-GO/P0-P1 blocking, delta re-review of the same revision, the
   stock-plugin prohibition, and the reduced-roster rule; the two-round
   divergence stop lives in the orchestration skill's review-briefs section.
3. ~~The stock-Codex boundary~~ — **recovered**: the bridge README (both
   languages) now scopes its fail-closed fallback to rescue work only.
4. ~~Failure-recovery triggers~~ — **recovered**: a four-line AGENTS.md section.
5. ~~Verification discipline~~ — **recovered**: the PR template's Verification
   section now carries the order ladder and "no observation, no claim".
6. **Stop-hook wiring** for wholesale pastes and its `disableAllHooks` opt-out
   — still lost; restoring the hook assembly is a user-visible behavior change
   (a Stop entry in a shipped plugin's hooks.json), deliberately not folded
   into this PR. The CI gate remains.
7. ~~"Config is prompt"~~ — **recovered**: a two-line AGENTS.md section.
8. ~~Worktree mechanics~~ — **recovered**: dev.md Worktree local setup
   (base-is-HEAD, `dist` not needed / install-on-Cannot-find-module).
9. ~~Delegation details~~ — **recovered**: explicit `subagent_type` in the
   AGENTS.md Delegation section; the concurrency note in the orchestration
   skill's batching line.
10. ~~MCP routing~~ — **recovered**: a four-line AGENTS.md MCP routing section
    (context7 first; the orchestrator does not use sequential_thinking).

AGENTS.md after the restore is ~2.5 KB (was 9948 bytes before the prune,
170 bytes at the prune, 754 bytes after the first recovery pass). The restore
is justified by decision-time presence (rules needed at time zero must be
resident), not by the ablation — the ablation only showed the small-task
setting did not need them.
