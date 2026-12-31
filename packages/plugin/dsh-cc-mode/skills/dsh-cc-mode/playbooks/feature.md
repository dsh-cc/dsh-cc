# feature — additive change, planned and verified per step

**Entry condition.** An additive change, any size.

## Steps

1. **Select working branch** — § Branch discipline, before the first edit.
   - Read `../references/principles.md` before editing; apply the
     entries that match the change.
2. **Plan gate** — § Plan first. Every feature is plan-gated; never leave plan mode
   with an open P0/P1.
3. **Delegate** — § Delegation. Delegate at least one step whenever the change spans
   more than the main thread can verify inline.
4. **Verify** per the plan's per-step verification list, on the real artifact.
5. **Order commits** — rebase ONLY when the branch has no upstream; if it is pushed,
   add commits on top and never rewrite pushed history.

**Exit artifact.** The feature plus the plan's verification list with per-step results.

**Ends in.** `ship-pr.md`
