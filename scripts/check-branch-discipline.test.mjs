#!/usr/bin/env node
/**
 * Self-test for check-branch-discipline.mjs.
 *
 * Seeds a throwaway git repo and drives the gate through every observable
 * state the decision reads (branch name, detached HEAD, MERGE_HEAD, override
 * env). Asserts exit codes only — the exit code is the contract the
 * pre-commit caller depends on.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const gate = path.resolve(import.meta.dirname, "check-branch-discipline.mjs");

/** A committed repo sitting on `branch`. */
function seedRepo(branch) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "branch-discipline-"));
  const run = (args) =>
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  run(["init", "-q"]);
  run(["config", "user.email", "t@t"]);
  run(["config", "user.name", "t"]);
  run(["commit", "-q", "--allow-empty", "-m", "seed"]);
  run(["branch", "-m", branch]);
  return dir;
}

/** Exit code of the gate for a repo, with optional env overrides. */
function gateExit(dir, env = {}) {
  try {
    execFileSync(process.execPath, [gate], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, ...env },
    });
    return 0;
  } catch (error) {
    return error.status ?? 1;
  }
}

let failures = 0;
function expect(name, actual, want) {
  if (actual === want) console.log(`ok - ${name}`);
  else {
    console.error(`FAIL ${name}: exit ${actual}, want ${want}`);
    failures++;
  }
}

const cases = [
  {
    name: "feature branch is allowed",
    setup: () => ({ dir: seedRepo("worktree-thing"), env: {} }),
    want: 0,
  },
  {
    name: "detached HEAD is allowed",
    setup: () => {
      const dir = seedRepo("worktree-thing");
      execFileSync("git", ["checkout", "-q", "--detach", "HEAD"], { cwd: dir, stdio: "ignore" });
      return { dir, env: {} };
    },
    want: 0,
  },
  {
    name: "direct commit on main is blocked",
    setup: () => ({ dir: seedRepo("main"), env: {} }),
    want: 1,
  },
  {
    name: "ALLOW_MAIN_COMMIT=1 overrides on main",
    setup: () => ({ dir: seedRepo("main"), env: { ALLOW_MAIN_COMMIT: "1" } }),
    want: 0,
  },
  {
    name: "a merge on main is allowed",
    setup: () => {
      const dir = seedRepo("main");
      // The exact on-disk state git creates while resolving a merge.
      writeFileSync(path.join(dir, ".git", "MERGE_HEAD"), "0".repeat(40) + "\n");
      return { dir, env: {} };
    },
    want: 0,
  },
];

for (const { name, setup, want } of cases) {
  const { dir, env } = setup();
  expect(name, gateExit(dir, env), want);
  rmSync(dir, { recursive: true, force: true });
}

if (failures > 0) process.exit(1);
console.log("check:branch-discipline self-test OK");
