# Launcher: Jest to Vitest

Read [README.md](README.md) once before your first run. Then paste this into Claude Code, in a clean checkout of `dev`. Change `1` to do more lanes one after another. Run it on as many machines as you like, as often as you like.

```text
LANES: 1

Continue this repository's Vitest migration.

1. Read .claude/skills/vitest-migration/SKILL.md and .claude/skills/workflow/references/parallel-lanes.md in full, and follow them. They win over anything you remember.
2. You are the main agent. Claim a lane with scripts/dev/lane.ts, give the work to the Sonnet worker the lane names, read their diffs yourself, and run the checks.
3. You may, for the lane you claim only: create and push its claude/vitest-*-try* branch, open its draft pull request into dev, mark it ready, answer its CI and review findings, and update the board in the tracking issue.
4. You may not: merge, push to any other branch, change product code, weaken a test, or use a real database.
5. Do the number of lanes above, then stop. If nothing is free, say so and stop.

End with: the pull request, files converted out of the lane's list, the compare line, the broken-line table, what stayed on Jest and why, and what you did not check.
```

**Good to know**

- Most lanes need no Docker. The `db-*` lanes do.
- The last lane, `finish`, removes Jest. It is offered only when every other lane is merged.
