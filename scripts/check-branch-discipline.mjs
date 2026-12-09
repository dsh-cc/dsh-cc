#!/usr/bin/env node
/**
 * Local branch discipline: refuse a DIRECT commit on `main`.
 *
 * This is the executable form of "never edit/commit directly on main" — the
 * prose version was pruned from AGENTS.md, and a rule with a mechanical
 * counterpart belongs in a gate, not in prompt text.
 *
 * Runs from pre-commit ONLY. It cannot run in presubmit: CI checks out a
 * detached HEAD, where "which branch am I on" has no answer. Consequently it
 * protects local commits and is not a merge gate.
 *
 * Exempt states (both are legitimate):
 *  - MERGE_HEAD present — merging a PR from the main checkout is the
 *    sanctioned integration path;
 *  - ALLOW_MAIN_COMMIT=1 — explicit override for release bookkeeping that
 *    must land on main.
 *
 * Exit 0 = allowed, 1 = blocked.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const PROTECTED = new Set(["main", "master"]);
const ALLOW_ENV = "ALLOW_MAIN_COMMIT";

/** Run git, returning trimmed stdout or undefined when the command fails. */
function git(args) {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

const branch = git(["symbolic-ref", "--short", "-q", "HEAD"]);
if (branch === undefined || branch === "") {
  // Detached HEAD (CI, bisect, tag build): no branch to protect.
  process.exit(0);
}
if (!PROTECTED.has(branch)) process.exit(0);

if (process.env[ALLOW_ENV] === "1") {
  console.log(`check:branch-discipline — override via ${ALLOW_ENV}=1 on "${branch}"`);
  process.exit(0);
}

const mergeHead = git(["rev-parse", "--git-path", "MERGE_HEAD"]);
if (mergeHead !== undefined && existsSync(mergeHead)) process.exit(0);

console.error(
  `check:branch-discipline — refusing a direct commit on "${branch}".\n` +
    "  main takes changes through a pull request: work on a branch (or a\n" +
    "  worktree session) and merge. Release bookkeeping that must land on\n" +
    `  main: re-run with ${ALLOW_ENV}=1.`,
);
process.exit(1);
