#!/usr/bin/env node
/**
 * Self-test for check-agent-prose.mjs: runs the gate against a seeded
 * temporary git repo to prove each rule fires and the clean tree passes.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const gate = path.resolve(import.meta.dirname, "check-agent-prose.mjs");

function run(args = [], opts = {}) {
  return execFileSync(process.execPath, [gate, ...args], {
    encoding: "utf8",
    ...opts,
  });
}

/** Seed a tiny git repo with one agent-facing md file; return {dir, output}. */
function seed(name, body, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agent-prose-${name}-`));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  mkdirSync(path.join(dir, "docs"));
  writeFileSync(path.join(dir, "docs", "page.md"), body);
  for (const [p, c] of Object.entries(extra)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), c);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "seed"], { cwd: dir });
  // Point the gate at the seeded repo by overriding its root: the gate
  // resolves root from its own location, so run it with cwd=dir and a
  // copy of the script.
  const script = path.join(dir, "check-agent-prose.mjs");
  writeFileSync(script, readGateSource().replace(/path\.resolve\(import\.meta\.dirname, "\.\."\)/, JSON.stringify(dir)));
  let out = "";
  let code = 0;
  try {
    out = execFileSync(process.execPath, [script], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    out = (e.stdout ?? "") + (e.stderr ?? "");
    code = e.status ?? 1;
  }
  return { dir, out, code };
}

function readGateSource() {
  return require("node:fs").readFileSync(gate, "utf8");
}

import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

let failures = 0;
function expect(name, cond, detail) {
  if (!cond) {
    console.error(`FAIL ${name}: ${detail ?? ""}`);
    failures++;
  } else console.log(`ok - ${name}`);
}

// R1 broken link
{
  const { out, code, dir } = seed("broken-link", "see [page](missing.md)\n");
  expect("R1 fires on broken link", code === 1 && out.includes("broken link"), out);
  rmSync(dir, { recursive: true, force: true });
}
// R1 marker out of range
{
  const { out, code, dir } = seed("range", "a 〔src:ws:docs/page.md#L5-L9〕 b\n");
  expect("R1 fires on out-of-range marker", code === 1 && out.includes("out of range"), out);
  rmSync(dir, { recursive: true, force: true });
}
// ellipsis example marker is skipped
{
  const { out, code, dir } = seed("ellipsis", "syntax: 〔src:ws:…〕 and 〔src:gr:x#L1-L1〕\n");
  expect("ellipsis marker skipped", code === 0, out);
  rmSync(dir, { recursive: true, force: true });
}
// clean tree
{
  const { out, code, dir } = seed("clean", "see [page](page.md) — fine 〔src:ws:docs/page.md#L1-L1〕\n");
  expect("clean tree passes", code === 0, out);
  rmSync(dir, { recursive: true, force: true });
}
// R5a: citation of a nonexistent AGENTS.md section
{
  const { out, code, dir } = seed(
    "stale-section",
    "these are stated in AGENTS.md (MCP routing) and expanded here\n",
    { "AGENTS.md": "# AGENTS.md\n\n## Branch discipline\n" },
  );
  expect("R5a fires on stale AGENTS.md section citation", code === 1 && out.includes("stale AGENTS.md section"), out);
  rmSync(dir, { recursive: true, force: true });
}
// R5a negative: an existing section is fine
{
  const { out, code, dir } = seed(
    "live-section",
    "these are stated in AGENTS.md (Branch discipline) and expanded here\n",
    { "AGENTS.md": "# AGENTS.md\n\n## Branch discipline\n" },
  );
  expect("R5a allows an existing section", code === 0, out);
  rmSync(dir, { recursive: true, force: true });
}
// R5b: a deleted skill cited as a live home (name assembled so this test file
// does not itself trip the rule it exercises)
{
  const body = `the ${"change-" + "cookbook"} §2 stop line applies\n`;
  const { out, code, dir } = seed("deleted-skill", body);
  expect("R5b fires on deleted skill citation", code === 1 && out.includes("deleted skill cited"), out);
  rmSync(dir, { recursive: true, force: true });
}

if (failures > 0) process.exit(1);
console.log("check:agent-prose self-test OK");
