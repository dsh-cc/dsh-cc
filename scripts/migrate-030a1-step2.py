#!/usr/bin/env python3
"""Wave 2: Session.create(...) -> detachedSession(...).

Shapes handled:
  Session.create(X)                          -> detachedSession(X)
  Session.create(X, undefined, {header})     -> detachedSession(X, undefined, {header})
  Session.create(X, seed)                    -> detachedSession(X, seed)
  Session.create(X, [], header)              -> detachedSession(X, [], header)
Per-file asserts; log at .scratch/migrate-030a1-step2.log
"""
import re, subprocess, sys, os
os.chdir(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DRY = '--dry' in sys.argv
log = open('.scratch/migrate-030a1-step2.log','w')
files = [l.strip() for l in open('/tmp/statics-files.txt') if l.strip()]
done = []
for f in files:
    if '/node_modules/' in f: continue
    if 'AcpSession' in open(f).read() and 'Session.create(' not in open(f).read(): continue
    s = open(f).read()
    n = s.count('Session.create(')
    if n == 0: continue
    s2 = s.replace('Session.create(', 'detachedSession(')
    # import: replace Session value import with helper import
    # shape 1: import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
    s2 = re.sub(r"import (\w+), \{ Session, (\w+(?:, \w+)*) \} from '@deepseek-ai/dsh-session'",
                r"import \1, { \2 } from '@deepseek-ai/dsh-session'\nimport { detachedSession } from '@dsh-cc/agent-loop-mock'", s2)
    # shape 2: import { Session, X } from '@deepseek-ai/dsh-session'
    s2 = re.sub(r"import \{ Session, (\w+(?:, \w+)*) \} from '@deepseek-ai/dsh-session'",
                r"import { \1 } from '@deepseek-ai/dsh-session'\nimport { detachedSession } from '@dsh-cc/agent-loop-mock'", s2)
    # shape 3: import { Session } from '...' (only Session)
    s2 = re.sub(r"import \{ Session \} from '@deepseek-ai/dsh-session'\n",
                "import { detachedSession } from '@dsh-cc/agent-loop-mock'\n", s2)
    # shape 4: import Session from '@deepseek-ai/dsh-session'
    s2 = re.sub(r"import Session from '@deepseek-ai/dsh-session'\n",
                "import { detachedSession } from '@dsh-cc/agent-loop-mock'\n", s2)
    # shape 5: import Session, { X } from '...'
    s2 = re.sub(r"import Session, \{ (\w+(?:, \w+)*) \} from '@deepseek-ai/dsh-session'",
                r"import { \1 } from '@deepseek-ai/dsh-session'\nimport { detachedSession } from '@dsh-cc/agent-loop-mock'", s2)
    if 'detachedSession' in s2 and "@dsh-cc/agent-loop-mock" not in s2:
        # Session came from another import shape: add after first import
        lines = s2.split('\n')
        for i,l in enumerate(lines):
            if l.startswith('import '):
                lines.insert(i+1, "import { detachedSession } from '@dsh-cc/agent-loop-mock'")
                break
        s2 = '\n'.join(lines)
    assert "@dsh-cc/agent-loop-mock" in s2, f"no import anchor: {f}"
    # 'Session' type references may remain (type-only uses) — keep if present
    if 'Session' in re.sub(r"import[^\n]*\n", "", s2) and 'SessionId' not in s2 and 'SessionEvent' not in s2 and 'SessionHeader' not in s2 and 'SessionStore' not in s2 and 'SessionFork' not in s2 and 'SessionSeq' not in s2 and 'AcpSession' not in s2 and 'SessionQuery' not in s2 and 'session' not in s2.lower():
        pass
    if not DRY: open(f,'w').write(s2)
    log.write(f"M {f} ({n} sites)\n"); done.append(f)
log.write(f"SUMMARY {len(done)} files\n")
print(f"migrated {len(done)} files dry={DRY}")
log.close()
