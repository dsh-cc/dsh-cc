#!/usr/bin/env node
/**
 * Agent-prose hygiene gate (config-optimization program, 2026-12-09).
 *
 * Enforces mechanically-checkable invariants over agent-facing prose so the
 * rules do not need to live in prompt text:
 *
 *  R1  Every local markdown link, include path, and 〔src:ws:〕 marker in
 *      agent-facing prose resolves to a tracked file.
 *  R2  Category enums named in dsh-cc-writing review rubrics exist in the
 *      canonical enum (contracts.md).
 *  R3  No agent-facing prose claims a shipped command "does not exist" /
 *      "lands later" when the code is present (checked for /permissions grant).
 *  R4  dsh-cc-math prose must not claim scripts "land in later waves" — the
 *      runtime is fully landed.
 *
 * Exit 0 = clean; exit 1 = violations printed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const fail = [];

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

/** All git-tracked files (excluding docs/plans and specs — historical archives). */
const tracked = new Set(
  git(["ls-files"])
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean),
);

const agentFacing = [...tracked].filter(
  (f) =>
    /\.md$/.test(f) &&
    !f.startsWith("docs/plans/") &&
    !f.startsWith("specs/") &&
    !f.startsWith("docs/cc-parity-matrix.md") && // generated
    !f.startsWith("docs/claude-code-capabilities") &&
    !f.startsWith("README") && // root README parity block is generated
    !f.includes("/tests/fixtures/") &&
    !f.startsWith("packages/evaluation/vwa-eval/fixtures/gold/") && // intentional partial snapshot
    !f.includes("/__snapshots__/"), // snapshot files contain code spans
);

// R1: resolve links and markers
for (const file of agentFacing) {
  const text = readFileSync(path.join(root, file), "utf8");
  const rel = (target) => {
    const resolved = path.join(path.dirname(file), target.split("#")[0]);
    return path.normalize(resolved);
  };
  for (const m of text.matchAll(/\]\(([^)#\s]+)[^)]*\)/g)) {
    const target = m[1];
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    if (!/\.(md|yml|yaml|json|ts|mjs|js|sh|txt)$/.test(target)) continue; // skip code spans
    if (!tracked.has(rel(target))) {
      fail.push(`R1 broken link: ${file} -> ${target}`);
    }
  }
  for (const m of text.matchAll(/〔src:ws:([^#〕]+)(?:#L(\d+)(?:-L(\d+))?)?〕/g)) {
    const target = m[1];
    const lo = Number(m[2]);
    const hi = Number(m[3] ?? m[2]);
    if (target === "…" || target.includes("…")) continue; // syntax examples
    if (!tracked.has(path.normalize(target))) {
      fail.push(`R1 broken marker path: ${file} -> ${target}`);
      continue;
    }
    if (lo !== undefined && Number.isFinite(lo)) {
      const lines = readFileSync(path.join(root, target), "utf8").split("\n");
      if (hi > lines.length) {
        fail.push(`R1 marker out of range: ${file} -> ${target}#L${m[2]}-${m[3] ?? ""} (file has ${lines.length} lines)`);
      }
    }
  }
}

// R2: writing-plugin rubric categories named in prose must exist in the
// rubric's own category table.
const rubric = "packages/plugin/dsh-cc-writing/skills/writing-workflow/references/review-rubric.md";
if (tracked.has(rubric)) {
  const text = readFileSync(path.join(root, rubric), "utf8");
  const known = new Set(
    [...text.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]),
  );
  if (known.size < 8) throw new Error("R2: category table parse failed");
  for (const m of text.matchAll(/an? `([a-z][a-z-]+)` (?:finding|category)/g)) {
    if (!known.has(m[1])) fail.push(`R2 unknown category: ${rubric} references "${m[1]}" not in its category table`);
  }
}

// R3: stale "does not exist" claims about the shipped grant command
const grantPresent = existsSync(
  path.join(root, "packages/interaction/command-permissions/src/index.ts"),
);
if (grantPresent) {
  for (const file of agentFacing) {
    const text = readFileSync(path.join(root, file), "utf8");
    if (/permissions grant[^.]*does not exist/i.test(text)) {
      fail.push(`R3 stale claim: ${file} says /permissions grant does not exist`);
    }
  }
}

// R4: math plugin must not claim deferred waves
const mathSkill = "packages/plugin/dsh-cc-math/skills/math-research/SKILL.md";
if (tracked.has(mathSkill)) {
  const text = readFileSync(path.join(root, mathSkill), "utf8");
  if (/land in later waves/i.test(text)) fail.push(`R4 stale claim: ${mathSkill} claims scripts land in later waves`);
  for (const f of ["README.md", "README.zh.md"].map((n) => `packages/plugin/dsh-cc-math/${n}`)) {
    if (tracked.has(f) && /land in later waves/i.test(readFileSync(path.join(root, f), "utf8"))) {
      fail.push(`R4 stale claim: ${f} claims scripts land in later waves`);
    }
  }
}

// R5a: a citation of a section in AGENTS.md must name a section that exists.
// Prose that says "stated in AGENTS.md (Some Section)" becomes a dangling
// reference the moment that section is pruned.
if (tracked.has("AGENTS.md")) {
  const headings = new Set(
    readFileSync(path.join(root, "AGENTS.md"), "utf8")
      .split("\n")
      .map((line) => line.match(/^#{1,6}\s+(.+?)\s*$/)?.[1])
      .filter(Boolean),
  );
  for (const file of agentFacing) {
    const text = readFileSync(path.join(root, file), "utf8");
    for (const m of text.matchAll(/AGENTS\.md\s*\(([^)]+)\)/g)) {
      const section = m[1].trim();
      if (!headings.has(section)) {
        fail.push(`R5 stale AGENTS.md section citation: ${file} cites "AGENTS.md (${section})"`);
      }
    }
  }
}

// R5b: a deleted skill must not still be cited anywhere as a live home.
// The name is assembled so this gate's own source does not trip the rule it
// enforces (the file must name the skill to detect it).
const DELETED_SKILLS = ["change-" + "cookbook"];
for (const file of tracked) {
  if (
    !/\.(md|mjs|sh|ts|ya?ml|json)$/.test(file) ||
    file.startsWith("docs/plans/") ||
    file.startsWith("specs/") ||
    file.includes("/tests/fixtures/")
  ) {
    continue;
  }
  const text = readFileSync(path.join(root, file), "utf8");
  for (const name of DELETED_SKILLS) {
    if (text.includes(name)) {
      fail.push(`R5 deleted skill cited: ${file} mentions "${name}" (skill removed)`);
    }
  }
}

if (fail.length > 0) {
  console.error(`check:agent-prose — ${fail.length} violation(s):`);
  for (const line of fail) console.error("  " + line);
  process.exit(1);
}
console.log("check:agent-prose OK");
