# Code-intelligence health runbook

Operational notes for the Serena MCP path (the production code-intelligence
path; see the "IDE integration / LSP" row in `docs/cc-parity-matrix.md`).

## Health check

```
serena project health-check
```

Uses the installed `serena` binary (see the Serena install pin in the root
README) — the same binary the MCP mount starts, so the check exercises the
production version instead of re-resolving a possibly different one via
`uvx`.

- Exits 1 on failure (since v1.7.0); a zero-match `find_symbol` during the
  check counts as failure.
- **Caveat**: this spawns a separate process with its own language
  server. It validates project configuration, not the live session's
  server — a passing health check does not prove the in-session LS is
  healthy, and vice versa.

## Index pre-warming

```
serena project index
```

The symbol cache is per-worktree: a fresh worktree starts cold even if the
main checkout is already indexed. Pre-warming is optional in worktrees —
useful for long sessions on large projects, skippable otherwise (first
symbol queries pay the indexing cost once).

## Startup failure behavior

The `~/.claude.json` (user-scope) discovery path defaults
`failOnStartupError: true`: a failed Serena startup rejects plugin
activation loudly in logs — it is not silent. However, the model is not
told the tools are missing; a session whose `mcp__serena__*` calls all fail
mysteriously may simply be a startup failure. Check the harness logs first.

## Failure classes

| Class | What it looks like | Visible to the model? |
| --- | --- | --- |
| a. MCP startup failure | plugin activation rejected at session start | No — loud in logs only (`failOnStartupError`), the model is not told tools are missing |
| b. Mid-session LS crash | Serena tool calls return errors | Yes, as tool errors |
| c. Stale/empty/misrouted results | indexing races or per-language routing bugs return successful but wrong/empty results | No — successful tool results, structurally invisible to hooks; carried by the prompt-level fallback rules below |
| d. Other tool-level errors | individual tool failures (timeouts, bad args) | Yes, as tool errors |

## Prompt-level fallback rules

These are prompt rules, not hook-enforced behavior: class (c) failures look like
successful tool results, so the model must apply them itself. They are injected
by the `serena-first` prompt section
(`packages/compat/cc-prompt-extras/src/serena-first.ts`) and expanded here.

- An EMPTY `find_symbol` / `get_symbols_overview` is not ground truth — confirm
  with one cheap probe (a `grep` for an obvious token in that file, or
  `get_diagnostics_for_file`) before concluding "no symbols".
- After 2 Serena tool errors within 5 minutes: stop retrying Serena, use built-in
  Read/Grep/Edit, and note the degradation to the user. Recovery ladder before
  falling back: `get_diagnostics_for_file` → `get_current_config` →
  `mcp__serena__restart_language_server` if available → built-ins.
- Experimental languages (Deno, Erlang, LaTeX, Nextflow, Wolfram) degrade to
  built-ins by default.
- Where these rules conflict with Serena's injected `initial_instructions`, these
  rules win.
- The pinned install (v2.1.0) carries the v1.6.0 Svelte↔TypeScript routing
  fixes; these rules target the general class.
