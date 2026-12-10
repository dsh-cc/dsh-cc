# investigation — answer how, where, or why something works

**Entry condition.** A question about how/where/why something works. Read-only: this
playbook edits nothing and commits nothing, so it carries no branch step.

## Steps

1. **Scope the question** — state the exact question to settle and the smallest set of
   anchors that can settle it.
2. **Locate anchors** — symbol tools and grep first; hand a bulk sweep to the `explore`
   scout under its native `path:line` contract.
3. **Read the minimal set** — read only what the anchors point at; follow the chain to
   the grounded claim, then stop.
4. **Verify one load-bearing claim live** when it is runnable — run the command and
   capture its exit code. A code-level inference is a hypothesis, not a finding.

**Exit artifact.** A cited explanation with the sections
`Overview / Key concepts / How it works / Where things live / Gotchas`. Every claim
carries `file:line`; the live-verified claim names its command and exit code.

**Ends in.** Hand-back — names the next playbook when a change follows (`bug-fix.md`,
`feature.md`, `refactoring.md`, `design-doc.md`).
