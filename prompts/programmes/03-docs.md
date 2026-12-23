# Launcher: docs revamp

Read [README.md](README.md) once before your first run. Then paste this into Claude Code, in a clean checkout of `dev`. One lane is one domain, such as payments or chat. A lane is large, so leave `LANES` at 1.

```text
LANES: 1

Rewrite the next domain of this repository's documentation.

1. Read .claude/skills/docs-revamp/SKILL.md, .claude/skills/documentation/SKILL.md, docs/AGENTS.md and .claude/skills/workflow/references/parallel-lanes.md in full, and follow them. They win over anything you remember.
2. You are the main agent. Claim a lane with scripts/dev/lane.ts, write the inventory and the page list, then give the pages to documentation-writer workers (Sonnet, high effort) and check their claims against the code yourself.
3. You may, for the lane you claim only: create and push its claude/docs-*-try* branch, open its draft pull request into dev, mark it ready, answer its CI and review findings, and update the board in the tracking issue.
4. You may not: merge, push to any other branch, change code beyond the link in a comment (the finish lane also does what its section says), delete a page before every fact in it has a home or a stated reason to go, or copy business values out of Notion.
5. Do the number of lanes above, then stop. If nothing is free, say so and stop.

End with: the pull request, lines and diagrams before and after, decisions folded and where each one is now, what was deleted and why, wrong code or comments you saw, and what you could not verify.
```

**Good to know**

- Only `finance` is offered at first. It is the model for the rest, so the other lanes open once the owner has merged it.
- The `booking` lane stops after its plan and waits for the owner. That is intended.
- You can help most by reading the result: open a page on your phone, with no code beside it. If you cannot follow it, say where in the pull request.
