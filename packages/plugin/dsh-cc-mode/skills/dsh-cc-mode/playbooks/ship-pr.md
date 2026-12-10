# ship-pr — land a verified change as a PR

**Entry condition.** A change is verified on the task's working branch.

## Steps

1. **Confirm the branch** — if `HEAD` is the default branch by mistake, create a new
   branch AT `HEAD` and stop for the user: both refs still point at those commits. This
   mode never resets or rewrites the default branch; the user decides what happens to
   it next.
2. **Final gate run**, with exit codes recorded.
3. **Open the PR** per § Branch discipline's body shape — title `type(scope): subject`,
   body under 40 lines with the named sections and empty ones dropped.
4. **Re-read the PR body against the diff** — what the body claims and what the diff
   shows must agree.

**Exit artifact.** The PR.

**Ends in.** Terminal.
