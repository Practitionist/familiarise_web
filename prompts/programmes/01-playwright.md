# Launcher: Playwright journeys

Read [README.md](README.md) once before your first run. Then paste this into Claude Code, in a clean checkout of `dev`. One lane is one browser journey.

```text
LANES: 1

Write the next planned browser journey for this repository.

1. Read .claude/skills/playwright/SKILL.md, docs/testing/playwright.md and .claude/skills/workflow/references/parallel-lanes.md in full, and follow them. They win over anything you remember.
2. You are the main agent. Claim a lane with scripts/dev/lane.ts, check in the code that the journey can finish with every vendor off, write the short plan, then give the writing to one Sonnet worker at high effort and read its diff yourself.
3. You may, for the lane you claim only: create and push its claude/playwright-*-try* branch, open its draft pull request into dev, mark it ready so that CI runs the journey, answer its CI and review findings, and update the board in the tracking issue.
4. You may not: merge, push to any other branch, build the app, add a test-only switch to the product, skip or retry a journey, or use a real database or vendor.
5. Do the number of lanes above, then stop. If nothing is free, say so and stop.

End with: the pull request, what the person does and which row proves it, the CI run where it passed, the CI run where it failed on purpose, and what you did not check.
```

**Good to know**

- If you have Docker, you can run a journey yourself. It builds the app, so it takes a while and overwrites `.next`:

  ```bash
  scripts/dev/e2e-local.sh <journey>.spec.ts --headed
  ```

- A red `Browser journeys` job does not turn the pull request red. Open the job and look.
