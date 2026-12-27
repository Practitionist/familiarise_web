---
name: documentation
description: How documentation is written, placed and kept short so that people and AI agents can both use it — which facts go in a code comment, a docs page, an agent file, the README, the private wiki or an issue; how long a page is; which diagram it needs (HLD, LLD, state, sequence, flowchart, ER); worked examples with real numbers; naming what enforces each rule; decisions written beside the part they explain instead of in ADR files; folder and page numbering; and how to rewrite a whole domain without losing a fact. Use when the user says "write the docs", "update the docs", "document this", "explain this subsystem", "HLD", "start-here", "runbook", "worked example", "docs are stale", "too verbose", "add a diagram", "ADR", "record this decision", "where should this go", or when editing anything under docs/, .claude/skills/, AGENTS.md or prompts/.
---

# Documentation

Write one set of docs for people and AI agents. A person must understand the system from the page alone, without the code open. An agent must find the rule, what enforces it and the file. A page does both when it opens with plain sentences and a diagram and ends with a short "Where in code".

**A small set of true pages beats a large set nobody trusts.** Removing a page that is wrong or repeated is as useful as writing one.

## Where a fact goes

| Place                  | What belongs there                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------- |
| Code comment           | Why this line or file is unusual, and what must never break                        |
| `docs/`                | How parts work together: diagrams, rules and their enforcers, reasons, recovery    |
| `AGENTS.md` and skills | Short dos and don'ts for agents, with links into `docs/`                           |
| README                 | What this is, how to start it, where to look                                       |
| The private wiki       | Prices, legal advice, strategy, and values the owner changes without a code change |
| Issues                 | Plans, open work, bugs, progress                                                   |

Each fact has one home; every other place links to it. Unsure: `references/where-things-go.md`.

## Read what the task needs

| Task                                             | Read                                |
| ------------------------------------------------ | ----------------------------------- |
| Any page in this repository                      | `references/this-repo.md`, always   |
| Write or shorten a page, an example or a runbook | `references/writing-a-page.md`      |
| Choose or fix a diagram                          | `references/diagrams.md`            |
| Record why something is as it is                 | `references/decisions.md`           |
| Add, name, renumber or move a page or folder     | `references/numbering-and-names.md` |
| Rewrite many pages, or delete old ones           | `references/rewriting-a-domain.md`  |
| Write a skill, an `AGENTS.md` or a prompt        | `references/agent-files.md`         |

## The rules that always hold

1. **The code decides.** Open the code for every claim about behaviour, and search for every constraint, job, function and path you name. Never write from memory or from an older page.
2. **Name what enforces each rule:** a database constraint, a conditional write, a lock, an app check, or a job that repairs it.
3. **Show it, then say it.** A flow with three or more branches is a diagram with a short table, not paragraphs of edge cases.
4. **Give one worked example per flow, with real numbers,** times with a zone, and the state after each step.
5. **Say what is true now.** Label anything not built yet **(planned)**. History goes in the last section, in one line each.
6. **Cite files and functions, never line numbers.** They are wrong within weeks.
7. **Cut by kind, not by length.** Never drop a rule, a limit, a reason or a way to recover without saying where it went.
8. **Full, plain sentences.** Explain a term the first time it appears.

## Before the pull request

1. Every name and path on the page was looked up. Every planned behaviour is labelled.
2. The checks in `references/this-repo.md` pass: links and paths, page length, diagrams, formatting.
3. The index of the folder lists the page, and nothing links to a page you removed.
4. The pull request says what was removed and where it now lives, what was not verified, and any fault you saw in the code. A docs pull request reports faults; it does not fix them.
