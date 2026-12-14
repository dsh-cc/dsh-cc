#!/usr/bin/env python3
"""Wave 3: ctx.sessions.create(X[, {meta}]) -> await liveSession(ctx, X[, meta]).

Adds a per-file async helper + testkit import. Sync-function contexts are
flagged afterwards by tsc (await in sync fn) and hand-fixed.
"""
import re, sys, os
os.chdir(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DRY = '--dry' in sys.argv
files = [l.strip() for l in open('/tmp/screate-files.txt') if l.strip()]
HELPER = """
/** Harness 0.3.0: live Session fixture (the store's direct create is gone). */
async function liveSession(ctx: Context, id: SessionId, meta?: { cwd?: string }): Promise<Session> {
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
  return createLiveSession(ctx, { id, ...(meta === undefined ? {} : { meta }) })
}
"""
done = 0
for f in files:
    s = open(f).read()
    if 'ctx.sessions.create' not in s: continue
    orig = s
    # 2-arg form first
    s = re.sub(r"ctx\.sessions\.create\(([^()]*(?:\([^()]*\))?[^()]*), (\{ meta: \{ [^}]*\} \})\)",
               r"await liveSession(ctx, \1, \2)", s)
    # 1-arg form
    s = re.sub(r"ctx\.sessions\.create\((SessionId\([^()]*(?:\([^()]*\))?[^()]*\))\)",
               r"await liveSession(ctx, \1)", s)
    s = re.sub(r"ctx\.sessions\.create\((brandString<SessionId>\([^()]*(?:\([^()]*\))?[^()]*\))\)",
               r"await liveSession(ctx, \1)", s)
    # multiline 2-arg meta form
    s = re.sub(r"ctx\.sessions\.create\(([^\n]+?), \{\n(\s*)meta: (\{[^}]*\}),\n\s*\}\)",
               lambda m: f"await liveSession(ctx, {m.group(1)}, {m.group(3)})", s)
    if 'ctx.sessions.create' in s:
        print("UNHANDLED SHAPE in", f); continue
    # import + helper insertion
    need_live = 'createLiveSession' in s and '@deepseek-ai/dsh-agent-loop-testkit' not in s
    if 'liveSession' in s and 'async function liveSession' not in s:
        # insert helper before first describe( or after last import
        lines = s.split('\n')
        # after imports block
        last_import = max(i for i, l in enumerate(lines) if l.startswith('import '))
        lines.insert(last_import + 1, HELPER)
        s = '\n'.join(lines)
    # ensure imports
    if need_live:
        s = re.sub(r"(import .*'@deepseek-ai/dsh-session-projection'\n)",
                   r"\1import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'\n", s, count=1)
    if 'createLiveSession' in s and 'agent-loop-testkit' not in s:
        m = re.search(r"(import .*from '@deepseek-ai/[^']+'\n)", s)
        s = s[:m.end()] + "import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'\n" + s[m.end():]
    if 'async function liveSession' in s:
        # helper needs types
        for typ, imp in [
            ('Context', "import { Context } from '@deepseek-ai/cordis'"),
        ]:
            pass
    if not DRY and s != orig:
        open(f,'w').write(s); done += 1
print('files written:', done)
