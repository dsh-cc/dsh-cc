# @dsh-cc/plugin-dsh-cc-mode

English | [中文](README.zh.md)

Official dsh-cc plugin for the dsh-cc operating mode, activated by the
`/dsh-cc-mode` token: plan-first, three-seat review, evidence discipline, and
playbook-routed work.

## Components

| Component | Purpose |
| --- | --- |
| `dsh-cc-mode` skill | The mode payload: plan-first, three-seat review, evidence discipline, and playbook routing. |
| `worker.md` | The plain-spawn subagent contract, read before any work. |
| 8 playbooks | `investigation`, `bug-fix`, `feature`, `refactoring`, `design-doc`, `ship-pr`, `long-run`, `pause-safely`. |

## Install

Use a client that supports plugin installation commands.

```text
/plugin marketplace add dsh-cc/dsh-cc
/plugin install dsh-cc-mode@dsh-cc
```

Activate the mode by typing `/dsh-cc-mode` in a message.

## Update

Update the marketplace first, then the installed plugin cache.

```text
/plugin marketplace update dsh-cc
/plugin update dsh-cc-mode@dsh-cc
```

Restart dsh after the update. A marketplace update by itself does not update
the installed plugin.

## What the mode changes

**Autonomy class.** Reversible work and local verification proceed without
asking. Irreversible actions — force-pushing a shared branch, a deploy or
release, destruction that reverting a task-branch commit does not restore, and
a message to a person or channel outside the session — are never delegated;
only the top-level in-mode agent may execute them, and only after the operator
confirms the exact action at the point of execution.

**Persistence boundary.** There is no persistent mode flag. The mode's state is
the conversation context (the skill body), the todo list, and a goal objective
when a long run is active. Survival of the mode body across context compaction
is unspecified; the user re-establishes the mode by typing `/dsh-cc-mode`.

**Project rules.** The mode defers to the project's AGENTS.md and the
orchestration skill; its two safety floors outrank them — the plan-first gate
and the irreversible-action return rule.

**Long-run limitation (v1).** A round that edits the operator's pre-existing
untracked file keeps the bytes and reports instead of committing.
