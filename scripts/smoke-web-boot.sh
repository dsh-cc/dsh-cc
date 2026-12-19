#!/usr/bin/env bash
# smoke-web-boot.sh — thin repo-root wrapper for the §D5 web presubmit gate
# (docs/plans/2026-12-18-web-single-plugin-bundle.md, D5 "Presubmit gate").
#
# What it gates (the incident class): the web install path shipping
# "boot-green, broken past boot" — a publishable package missing from the npm
# closure, a peer the host install does not carry, or a composition row that
# only fails at prompt assembly. All three shipped as "merged green, broken
# for every web user" in the r1 review of the single-plugin design.
#
# How it works (all inside scripts/smoke-web-boot.mjs — this file only
# anchors the invocation at the repo root, same wrapper discipline as
# scripts/smoke-profile-boot.sh):
#   1. self-test on a SIMULATED release-candidate workspace (no live npm) —
#      every documented assertion with documented markers.
#   2. one REAL end-to-end run against REAL packed artifacts of the current
#      worktree: pnpm pack the @dsh-cc/* closure of @dsh-cc/bundle-web,
#      serve it from an isolated 127.0.0.1 registry (upstream proxied for
#      every other name), `dsh plugin --profile web add` into a fresh
#      DSH_HOME, Boot A (spawned `dsh web --no-open --port 0`), Boot B
#      (in-process runProfile + probe plugin), the sqlite opt-in flip, and
#      the three deterministic negative fixtures (stub-collision,
#      missing-package, frozen-toolorder) asserted via their EXACT §D5
#      diagnostics.
#
# Watchdog discipline mirrors smoke-profile-boot.sh: the warm-up boot is
# unasserted so a cold one-time heal never masquerades as a regression, every
# leg carries its own hard timeout with TERM → KILL escalation, and an overall
# deadline caps the whole gate. Zero LLM calls; 127.0.0.1 only for hosting.
#
# Prereqs: `pnpm install` + `pnpm build` at this root, and the harness CLI
# pre-built at <repo>/../deepseek-harness/apps/cli (override with
# DSH_HARNESS_DIR; an npm-global dsh is the local fallback with a stderr
# note). Evidence lands under tmp/dsh-web-boot/<fixture>/.
# Local: `pnpm smoke:web-boot` (add --self-test to skip the real run).
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$repo_root/scripts/smoke-web-boot.mjs" "$@"
