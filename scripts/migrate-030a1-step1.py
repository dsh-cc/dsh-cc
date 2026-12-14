#!/usr/bin/env python3
"""Batch migration: harness 0.3.0-alpha.1 test fixtures.

Patterns (each with per-file assert, ratchet style):
  A. sessionData provider before SessionProjectionRegistry mounts
  B. SessionStore default import from dsh-session -> dsh-session-store
  D. AgentLoop { agents: [] } -> {}
Usage: python3 scripts/migrate-030a1-step1.py [--dry]
Writes a per-file log to .scratch/migrate-030a1-step1.log
"""
import sys, subprocess, re, os

DRY = '--dry' in sys.argv
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(root)

def find(pattern):
    out = subprocess.run(['grep','-rl','--include=*.ts'] + pattern + ['packages'],capture_output=True,text=True).stdout.split()
    return [p for p in out if '/node_modules/' not in p]

log = open('.scratch/migrate-030a1-step1.log','w')

# ---- Pattern A: cascade fix ----
GUARD = re.compile(r"(\n([ \t]*))if \(ctx\.get\('sessionProjections', false\) === undefined\) await ctx\.plugin\(SessionProjectionRegistry\)")
files_a = [f for f in subprocess.run(['grep','-rl','--include=*.ts','ctx.plugin(SessionProjectionRegistry)','packages'],capture_output=True,text=True).stdout.split() if '/node_modules/' not in f]
a_done = []
for f in files_a:
    if 'SessionDataService' in open(f).read(): continue
    s = open(f).read()
    def sub(m):
        nl, indent = m.group(1), m.group(2)
        return f"{nl}{indent}if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService){nl}{indent}if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)"
    s2, n = GUARD.subn(sub, s)
    # also handle bare mounts without the guard
    s2 = s2.replace("await ctx.plugin(SessionProjectionRegistry)",
        "if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)\n    await ctx.plugin(SessionProjectionRegistry)") if n == 0 and "await ctx.plugin(MemorySessionDataService)" not in s2 else s2
    if s2 == s: continue
    # add import after the projection import if not present
    if "MemorySessionDataService" not in s2.split('\n\n')[0] and "import" in s2:
        s2 = re.sub(r"(import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection')",
            r"\1\nimport { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'", s2, count=1)
    if "MemorySessionDataService" not in s2:
        # fallback: add after first import line
        lines = s2.split('\n')
        for i,l in enumerate(lines):
            if l.startswith('import '):
                lines.insert(i+1, "import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'")
                break
        s2 = '\n'.join(lines)
    assert "MemorySessionDataService" in s2, f
    if not DRY: open(f,'w').write(s2)
    log.write(f"A {f}\n"); a_done.append(f)

# ---- Pattern B: SessionStore import ----
files_b = find(['-e', "import SessionStore from '@deepseek-ai/dsh-session'"])
b_done = []
for f in files_b:
    s = open(f).read()
    s2 = s.replace("import SessionStore from '@deepseek-ai/dsh-session'",
                   "import SessionStore from '@deepseek-ai/dsh-session-store'")
    assert s2 != s, f
    if not DRY: open(f,'w').write(s2)
    log.write(f"B {f}\n"); b_done.append(f)

# ---- Pattern D: agents: [] ----
files_d = find(['-e','agents: \\[\\]'])
d_done = []
for f in files_d:
    s = open(f).read()
    s2 = s.replace("ctx.plugin(AgentLoop, { agents: [] })", "ctx.plugin(AgentLoop, {})").replace(
        "ctx.plugin(AgentLoop, {\n      agents: [],\n    })", "ctx.plugin(AgentLoop, {})")
    if s2 == s: continue
    if 'agents: []' in s2: continue  # leftover shapes: skip file, report
    if not DRY: open(f,'w').write(s2)
    log.write(f"D {f}\n"); d_done.append(f)

log.write(f"SUMMARY A={len(a_done)} B={len(b_done)} D={len(d_done)}\n")
print(f"A={len(a_done)} B={len(b_done)} D={len(d_done)} dry={DRY}")
log.close()
