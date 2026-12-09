# AGENTS.md

pnpm monorepo; packages under `packages/*`. Run `pnpm install --frozen-lockfile`
first. Package tests: `pnpm --filter <pkg> test`. Merge gate: presubmit CI.

## Branch discipline
Never commit directly on `main` — work on a branch or in a worktree, then merge
a pull request. `scripts/check-branch-discipline.mjs` enforces this in
pre-commit; merges and `ALLOW_MAIN_COMMIT=1` are exempt.
Never create or enter a worktree mid-session: the session cwd is fixed at
startup and serena stays bound to it — start a new session inside the worktree.

## Plan first
Enter plan mode before new features, refactors, migrations, deletions, or any
change spanning more than two or three files. The plan names the files, the
change in each, the order, and how to verify. Have it reviewed cold before
leaving plan mode (review-brief form: the `dsh-cc-agents-orchestration` skill);
an open P0/P1 is a blocker.

## Delegation
Pass an explicit `subagent_type` on every spawn — omitting it has caused real
spawn failures. Batch independent delegations in one assistant message (they
run concurrently). Report contracts and routing detail: the
`dsh-cc-agents-orchestration` skill.

## High-stakes changes
For irreversible or expensive choices (architecture, data model, deleting
subsystems, public API shape): task `dsh-cc-agents:critic` AND the two external
bridge lanes (cc-grok-bridge review; cc-codex-bridge carrying a review-only
brief) — three seats blind to each other, dispatched in the same assistant
message. Any NO-GO or open P0/P1 from any seat is a blocker: fold or reject
it, then delta re-review the SAME revision on every seat. The bridge fallback
is for rescue work only — a review pass never fills a seat with the stock
codex plugin. A reduced roster needs an explicit user decision.

## Failure recovery
Return to plan mode when the same problem fails two fixes, reality contradicts
a plan assumption, or scope exceeds the plan — never patch on top of a broken
plan. Route non-obvious root causes to `dsh-cc-agents:critic` before
re-planning.

## MCP routing
Library and framework docs: context7 first (resolve-library-id → query-docs),
before web search. The orchestrator does not use sequential_thinking — route
open-ended reasoning to `dsh-cc-agents:critic` instead.

## Config is prompt
Changes to AGENTS.md or agent contracts are prompt changes: state the
expected observable behavior change in the commit message and verify it in a
later real session. No observation, no claim.
