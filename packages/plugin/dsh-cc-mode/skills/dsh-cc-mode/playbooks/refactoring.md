# refactoring — pin the behavior contract, then move

**Entry condition.** A change that intends no behavior change, including
visual-parity-style migrations.

## Steps

1. **Select working branch** — § Branch discipline, before the first edit.
   - Read `../references/principles.md` before editing; apply the
     entries that match the change.
2. **Pin the behavior contract FIRST** — a characterization test, a snapshot, an
   equivalence harness, or a pixel-diff baseline harness. Typecheck and lint are NOT a
   pin. A visual-parity-style migration is behavior-preserving only relative to its
   baseline, so pin the baseline harness first.
3. **Name the target shape** — say what the code becomes before moving it.
4. **Move in behavior-preserving steps**, migrating callers and deleting the old API in
   the same wave.

**Exit artifact.** The pin, the refactor, and equivalence evidence on the real artifact
(for a visual-parity-style migration: zero image diff).

**Ends in.** `ship-pr.md`
