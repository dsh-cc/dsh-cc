# long-run — unattended rounds against a goal

**Entry condition.** An unattended objective: `long-run` WRAPPING an inner playbook (routing rule 2 — the inner playbook's gates hold
inside every round) or `long-run` standalone (routing rule h) when no inner playbook matched.

## Round recipe

1. **On the user's own turn**: state the exit predicate, then `create_goal` once with that objective.
2. **Per round: run the inner playbook's gates** — standalone, plan-first per step.
3. **Record the round baseline BEFORE the first edit**: `git status --porcelain` INCLUDING `??` untracked entries; `git stash create` (a
   read-only baseline OBJECT: it moves neither the worktree nor HEAD); a copy of every pre-existing UNTRACKED file's bytes into the
   baseline snapshot OUTSIDE the worktree (`git stash create` does not capture untracked content); each affected path's BASELINE INDEX
   ENTRY (its mode + staged blob, or "absent from the index"); the FULL repo-wide index baseline (every staged entry, not just the
   affected paths); and the round's owned-path list.
4. **Take the smallest evidence-justified step**, then **verify** it.
5. **Kept path — commit ONLY the round's own changes relative to the captured baseline.** Do NOT use `git add -p` (interactive;
   unusable in an unattended round), and do NOT use `git stash` / `git stash pop` (it resets tracked files to HEAD and can drop
   pre-existing dirty bytes on a failed split). Classify each path:
   - **(a) tracked and CLEAN at baseline** → `git add <path>` (valid because baseline = HEAD, so the file's post-round content IS the
     round-only change); verify the staged entry's blob hash equals `git hash-object <path>`.
   - **(b) ABSENT at baseline and owned by the round** (a new file) → `git add <path>` (same verification).
   - **(c) DIRTY or already-untracked at baseline** → build every blob in SCRATCH DIRECTORIES outside the worktree and stage with
     plumbing, working in BLOB HASHES only — never compare `git diff` text (the round's patch is taken against the recorded baseline
     bytes, which for a dirty path is not HEAD, so a textual comparison with `git diff --cached` disagrees by construction).
     Three distinct byte sources, never collapsed into one (collapsing them is how an operator edit leaks into the round commit):
     **(S1)** `HEAD:<path>`, the empty file when the path is absent at HEAD; **(S2)** the BASELINE INDEX entry's bytes — the blob
     staged at round start, or the saved untracked copy when the path had none (for an unstaged operator edit S2 equals S1);
     **(S3)** the PRE-ROUND WORKTREE bytes — the `git stash create` tree's content for that path, what the round patch is taken
     against (for variant A this differs from S2).
     Create `<tmpA>` and `<tmpB>`; write S1 to `<tmpA>/blob` and S2 to `<tmpB>/blob`; generate ONE patch from S3 to the post-round
     worktree — write S3 to `<tmpS>/blob`, `diff -u <tmpS>/blob <path>` — then rewrite its two header lines to `--- a/blob` /
     `+++ b/blob` (any equivalent normalization is fine, but the headers must name `blob`); copy the patch to `<tmpA>/p.patch` and
     `<tmpB>/p.patch`, and run `git apply -p1 p.patch` with the CWD in `<tmpA>` to obtain the COMMIT blob (S1 + round patch) and with
     the CWD in `<tmpB>` to obtain the INDEX blob (S2 + round patch); then, from the WORKTREE CWD (it must be a git repository —
     `git hash-object -w` run with the CWD in a scratch dir fails with `not a git repository`), hash each scratch file by absolute
     path: `git hash-object -w <tmpA>/blob` and `git hash-object -w <tmpB>/blob` (no `--unsafe-paths` is needed for either apply —
     every path is inside its CWD).
     Stage the commit blob with `git update-index --cacheinfo <mode>,<commit-blob>,<path>` where `<mode>` is the path's HEAD mode
     (from `git ls-tree HEAD -- <path>`; `100644` for a path absent at HEAD), verify the staged ENTRY's hash equals `<commit-blob>`,
     then `git commit`. **`git commit` commits the WHOLE index, so isolate the round first**: immediately before the commit, reset
     every staged path the round does NOT own to its HEAD blob (`git update-index --cacheinfo <head-mode>,<head-blob>,<that path>` —
     or `git rm --cached` when the path is not at HEAD), so an operator's staged edit on an unrelated file cannot ride along into the
     round's commit; after the commit, reinstall those captured baseline entries verbatim. Then install the index blob with
     `git update-index --cacheinfo <mode>,<index-blob>,<path>` where `<mode>` is the captured BASELINE INDEX entry's mode (the mode
     the operator's staging used, or the HEAD mode when the path had no baseline index entry), so an operator edit UNSTAGED at
     baseline stays an unstaged worktree diff and one STAGED at baseline stays STAGED (the installed entry's hash equals `<index-blob>`).
     Do NOT run `git checkout`, `git restore`, `git stash`, `git stash pop`, or `git add -p` on the path — those move the worktree and
     would destroy the pre-existing dirty bytes; every worktree byte must be identical before and after (the commit moves HEAD and the
     index only). If either blob cannot be built or a verification hash differs, do NOT commit: restore the captured baseline index
     entry and report the path. **Once the isolation resets begin, EVERY failure path — including a failing `git commit` (a rejecting
     hook, a concurrent lock) — must restore the FULL index baseline** (the unrelated entries reset for isolation plus the affected
     path's entry), not just the affected path's. A failed commit's postcondition is three-way, not one snapshot: HEAD and the INDEX
     both match the captured PRE-round baseline, while the WORKTREE bytes stay exactly as they were immediately before commit
     isolation — the round's own edits remain, uncommitted; nothing is rolled back in the worktree. On any failure do not `git add`
     the path: leave the worktree bytes as they stood after the round and report the mixed path. Keep all baseline copies, scratch
     dirs, and patches outside the worktree.
6. **Discarded path (rejected or discarded work) — do NOT commit it.** Restore ONLY tracked paths that were clean at the round
   baseline and edited solely by this round; delete `??` paths that were absent from the baseline list; leave dirty and pre-existing
   untracked paths untouched; when ownership of a path is uncertain, keep its changes and report the mix.
7. **External blocker** — record the condition and report it in the round's reply, leave the goal armed, and call `update_goal`
   `blocked` with the concrete condition only once the same condition has persisted for the harness minimum (default 3 consecutive
   rounds); never a silent return.
8. **When the predicate is verified** → `update_goal` `complete`. **Discoveries mid-run get their own branch/PR.**

**Exit artifact.** The iteration log (per round: baseline, owned paths, step, verification, kept/discarded) plus the landed result and
the terminal goal state (`complete` or `blocked`).

**Ends in.** Terminal — when the predicate is met, a `blocked` fires, or the round cap blocks the goal.
