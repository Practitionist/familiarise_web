# Programmes: launchers for long clean-ups

A programme is a big clean-up that many machines work on at once. Each one is a skill, which holds the whole procedure, and a launcher here, which is the text you paste. The rules live in the skill only.

| Launcher                             | Work                                                      | Skill              | Ends when                                  |
| ------------------------------------ | --------------------------------------------------------- | ------------------ | ------------------------------------------ |
| [01-vitest.md](01-vitest.md)         | Convert the Jest suites to Vitest, then remove Jest       | `vitest-migration` | Nothing of Jest is left                    |
| [02-playwright.md](02-playwright.md) | Write the planned browser journeys                        | `playwright`       | 12 to 15 journeys run in CI                |
| [03-docs.md](03-docs.md)             | Rewrite the docs with diagrams, decisions folded in       | `docs-revamp`      | Every domain is rewritten, no decision folder is left |

## How it works

```mermaid
sequenceDiagram
  actor A as Machine A
  actor B as Machine B
  participant G as GitHub
  participant O as Owner
  A->>G: create branch for lane 1
  G-->>A: created, lane 1 is yours
  B->>G: create branch for lane 1
  G-->>B: refused, it exists
  B->>G: create branch for lane 2
  G-->>B: created, lane 2 is yours
  A->>G: pull request for lane 1
  O->>G: reads and merges
```

A **lane** is one pull request of work. You never choose one: the agent takes the most important free lane. If a machine dies, another can take its lane over after 6 hours, unless its pull request is already open. Details: `.claude/skills/workflow/references/parallel-lanes.md`.

## Before you start

1. **Access.** You can push branches to this repository, and `gh auth status` shows you signed in. A Claude Code cloud session on this repository has both already, whatever that command says there.
2. **A clean checkout** of `dev`. For two lanes at once on one computer, use two checkouts.
3. **The model.** In Claude Code run `/model opus`, then `/effort medium`. The agent starts its own Sonnet workers.
4. **Docker**, only for the Vitest database lanes. Without it those lanes are left for someone else.

## While it runs

- **Progress:** the table in the tracking issue, or in a terminal:

  ```bash
  node_modules/.bin/tsx scripts/dev/lane.ts status vitest
  ```

- **It stopped half-way:** paste the same launcher in the same checkout. It continues its lane.
- **It finished:** paste it again for the next lane.
- **It asks you something about money, access, privacy or what the product should do:** pass the question to the owner. Do not guess.

## Never

- Merge a pull request, or tell the agent to. The owner does that.
- Give it a password, a key or a real customer's details. This repository is public.
- Let it use a real database. If it asks for one, stop it and tell the owner.
- Delete a `claude/...-try1` branch to free a lane. Wait for the takeover.
