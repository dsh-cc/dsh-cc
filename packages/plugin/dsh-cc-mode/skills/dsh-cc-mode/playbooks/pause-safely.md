# pause-safely — stop, quiesce, pause the goal, hand back

**Entry condition.** The user says stop / pause / going away. A stop always wins over
the unattended check, and the constraints take effect immediately.

## Steps

1. **Dispatch nothing new, and stop the in-flight work.**
   - `interrupt_agent`, argument `agent` = the NAME shown by `list_agents`, for EVERY
     running entry the list shows. A deeper descendant's own children keep running when
     only its parent is interrupted, so interrupt each running entry and, after a
     parent, re-read the list.
   - `job_kill`, argument `job_id` from `job_list`, on every running background bash job.
2. **Verify quiescence.** `list_agents` shows CONTINUABLE descendants only (a
   one-shot/foreground `Task` call never becomes a row there), so re-read `list_agents`
   until no row is running — re-reading after interrupting a parent, because a parent's
   own children keep running. Do not call the tree quiescent while any `Task` call you
   launched is still outstanding: if that call returns an agent id, interrupt that id
   too; if it returns none, wait for the call to finish before any write. Also re-read
   `job_list` until no job is running. An accepted interrupt is not proof of stopped.
   If something cannot be stopped, report exactly what remains active and do not race
   writes against it.
3. **Pause the goal — on this same user turn** (a direct top-level human request, the
   goal tools' requirement): `get_goal`; if a goal is present AND `phase: "active"`,
   `update_goal {goal_id, revision, action: "pause"}`. Any other phase (paused, blocked,
   complete) is reported, not paused. A paused goal is resumed only by the user with
   `/goal resume` — say so in the reply; never attempt `update_goal resume` on a paused
   goal.
4. **Durability split.** A "pause" / "going away" instruction permits ONE WIP commit on
   the task branch (explicit paths; if the task branch is the default branch, skip the
   commit and say so). A "stop" / "don't write anything" instruction forbids all writes
   — skip the commit entirely.
5. **Resume information is ALWAYS in the final reply**: the goal, the done/pending
   split, the resume point, the first command to rerun, and the paused-goal note
   (resume with `/goal resume`). It is persisted to a file only when the stop
   instruction permits writes: `<system temp dir>/dsh-cc-mode-<repo directory
   basename>-resume.md`, with the path stated in the reply.

**Exit artifact.** A quiescent work state plus a paused goal — or the precise list of
what could not be stopped — and the reply text (plus the resume file when permitted).

**Ends in.** Terminal.
