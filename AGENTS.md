# AGENTS.md

pnpm monorepo; packages under `packages/*`. Run `pnpm install --frozen-lockfile`
first. Package tests: `pnpm --filter <pkg> test`. Merge gate: presubmit CI.

## Branch discipline
Never commit directly on `main` — work on a branch or in a worktree, then merge
a pull request. `scripts/check-branch-discipline.mjs` enforces this in
pre-commit; merges and `ALLOW_MAIN_COMMIT=1` are exempt.

## Plan first
Enter plan mode before new features, refactors, migrations, deletions, or any
change spanning more than two or three files. The plan names the files, the
change in each, the order, and how to verify. Have it reviewed cold before
leaving plan mode (review-brief form: the `dsh-cc-agents-orchestration` skill);
an open P0/P1 is a blocker.
