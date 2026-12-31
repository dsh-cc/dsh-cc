# bug-fix — reproduce, isolate the cause, fix at the root, re-verify

**Entry condition.** A reproducible defect. A reproducible PERF defect also routes here:
vet the baseline with `benchmark-checklist`-style scrutiny before trusting it — the
benchmark bar is a gate inside this playbook, not a different route.

## Steps

1. **Select working branch** — § Branch discipline, before the first edit.
   - Read `../references/principles.md` before editing; apply the
     entries that match the change.
2. **Reproduce on the real surface BEFORE any edit** — capture the failing output and
   its exit code; a repro that is not on the real surface is not a repro.
3. **Isolate the cause with runtime evidence** — a code-level inference is a
   hypothesis, not a cause; drive the failure until the mechanism is observed.
4. **Smallest fix at the root** — fix the cause, not the symptom; no drive-by edits.
5. **Re-verify on the same surface** — rerun the step-2 command; it must now be green.

**Exit artifact.** The fix plus before/after verification output
(failing-repro-then-green), naming the command and its literal exit codes.

**Ends in.** `ship-pr.md`
