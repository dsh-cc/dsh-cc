# design-doc — when the deliverable is a design decision or plan

**Entry condition.** A design decision or a plan is the deliverable, including
evaluation DESIGN. Evaluation EXECUTION (scoring candidates under an established
harness) is unsupported in v1 — say so and stop; never silently reroute it.

## Steps

1. **Select working branch** — § Branch discipline, before the first edit.
2. **Draft** the document per the repo's plan conventions.
3. **Name self-check anchors** the document's own claims can be verified against.
4. **Three-seat blind review** — § Three-seat review: one dispatch, same four-part
   brief, on every seat.
5. **Fold findings**, then **delta re-review the same revision** until no seat has an
   open P0/P1.

**Exit artifact.** The document plus the review ledger (seat verdicts with their pinned
revisions).

**Ends in.** `ship-pr.md`
