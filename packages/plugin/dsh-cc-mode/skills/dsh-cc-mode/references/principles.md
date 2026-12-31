# principles — engineering rules the playbooks route into

Load this file when a playbook names it. These are the port-side rules taken
from pstack's `poteto-mode`, dissolved from 24 separate leaf skills into a
single reference and fixed to dsh-cc-mode's surfaces.

**Source.** pstack revision `0.15.48`; the `principle-*/SKILL.md` leaves
live under the pstack plugin's `skills/` directory at that revision (the
full install path is recorded in the design document, not shipped here).
Each entry below names its source leaf in backticks after the entry
title.

**Scope.** The mode's existing surfaces already govern evidence rules
(§ Evidence discipline), sub-task routing rules, pausing authority,
root-cause debugging, verifiable-unit sequencing, and caller migration
— those are deliberately absent here. Three source leaves are
excluded on purpose and recorded so a future revision does not
re-litigate them: `principle-experience-first` (user-facing taste,
not a discipline topic); `principle-exhaust-the-design-space` (the
three-seat review is already the divergence mechanism);
`principle-build-the-lever` (carrier mismatch — its "any non-trivial
work produces a rerunnable tool" requirement contradicts
investigation's read-only contract and belongs in a sibling skill).

Each entry is one line: WHEN it applies, followed by the rule.

## Shaping the change

- **Foundational thinking** (`principle-foundational-thinking`). Before
  writing logic: name the data shape first — the core types and
  structures the change introduces or touches. Downstream code gets
  obvious from the shape, not the other way round.
- **Redesign from first principles** (`principle-redesign-from-first-principles`).
  When integrating a new requirement into an existing design, redesign as
  if it had been foundational from day one; propagate the change through
  types, docs, and examples instead of bolting it on.
- **Subtract before you add** (`principle-subtract-before-you-add`).
  Sequence removal before construction; cut dead code, redundant
  validators, and stub references before building on the base, and
  design for observed usage, not speculative cases.
- **Minimize reader load** (`principle-minimize-reader-load`). When
  shaping code that's hard to trace, count layers and hidden state;
  collapse one-caller wrappers, shrink mutable scope, and derive
  instead of syncing.
- **Outcome-oriented execution** (`principle-outcome-oriented-execution`).
  For planned rewrites and migrations with explicit phase boundaries,
  converge on the target architecture; do not preserve throwaway
  compatibility states. Any permitted temporary breakage must be
  planned, scoped, and reversible, and the playbook's own
  behavior-preserving requirement (refactoring.md steps 2–4) still
  governs wherever it applies.

## Engineering the internals

- **Model the domain** (`principle-model-the-domain`). When writing
  stateful or branchy logic, encode the domain in a structure (state
  machine, typed model, table/registry, reducer, or the right
  collection) instead of scattering conditionals. Do not force it:
  keep boring code when the shape is clear, local, and unlikely to
  grow, and distrust an abstraction that adds indirection without
  removing branches or invalid states.
- **Boundary discipline** (`principle-boundary-discipline`). Guards
  live at system boundaries (CLI, config, network, external APIs).
  Inside, trust types and keep business logic pure.
- **Type system discipline** (`principle-type-system-discipline`).
  Make illegal states unrepresentable; brand semantic primitives;
  parse external data at boundaries; exhaust variants; derive types
  from authoritative schemas.
- **Make operations idempotent** (`principle-make-operations-idempotent`).
  Commands and lifecycle steps that run amid crashes and retries
  converge to the same end state; the next run reconciles what the
  previous one could have left behind, by evidence that holds wherever
  the previous run could have stopped.
- **Separate before serializing** (`principle-separate-before-serializing-shared-state`).
  When concurrent actors might write the same file, branch, key, or
  object, eliminate the sharing first; serialize structurally only
  when one shared writer is a real invariant.

## Checking the result

- **Test behavior, not implementation** (`principle-test-behavior-not-implementation`).
  When writing, changing, or keeping a test, assert what the code's
  users can observe; the test fails when behavior breaks and keeps
  passing when only internals change.
- **Explain the number** (`principle-explain-the-number`).
  Before running a measurement, write the decision it would change,
  name the result that would change it, and state the noise floor;
  stop when the run-to-run spread is larger than the effect. Name the limiter from a profile or counters taken during a
  run — a guess from reading the code is not a limiter. Rule out that
  the number measured something other than the work you think. Keep
  the run count, the spread, and the limiter with the number. (The
  reproducibility in § Evidence discipline covers the "script it and be
  able to rerun it" half; for a performance number in feature or
  refactoring work, the run itself carries the same vetting that
  bug-fix.md's entry condition applies to a PERF defect baseline.)
- **Fix the pattern, not the instance** (`principle-fix-root-causes`).
  When fixing a defect, find every place with the same fault — the
  playbook's "smallest fix at the root" names the root; this line
  extends the fix to every sibling instance the root cause predicts.
  When the state that triggered the symptom is legitimate, handle it
  where the code broke; when it should never exist, a check there
  hides the bug, so find what produced it. Guards, retries, swallowed
  errors, clamped values, and discarded state are the usual ways to
  hide a bug.
- **Encode lessons in structure** (`principle-encode-lessons-in-structure`).
  Catch yourself writing the same instruction a second time: encode
  the rule as a lint, metadata flag, runtime check, or script instead
  of more text. If the fix is structural, only use the structural fix.
  If the lesson needs judgment and cannot be encoded, make the
  instruction more prominent and add an example of the failure mode.
  When a deciding fact took a deep dig to find, propose the cheap,
  always-on signal that would have shown it at first look.
- **Laziness protocol** (`principle-laziness-protocol`). When
  refactoring, sizing a diff, or tempted to add abstractions, layers,
  or signal threading: bias to deletion and the smallest change that
  solves the problem. Consolidate decisions: do not repeat the same
  choice in several places; put it behind one source of truth and
  pass the result as a simple flag.
