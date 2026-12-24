# This repository

Everything here is true only for this repository. To use the skill elsewhere, copy the folder and rewrite this file.

## Where the layers are

| Layer                          | Reader                          | Holds                                                                                                     |
| ------------------------------ | ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `docs/start-here/`             | A new engineer, the owner, a PM | The big picture without code: diagrams, a glossary, each rule in plain English, one worked example a flow |
| `docs/<domain>/`               | An engineer changing that area  | States, rules with their enforcers, failures, runbooks                                                    |
| `.claude/skills/`, `AGENTS.md` | Agents                          | Orders and links. `CLAUDE.md` is only `@AGENTS.md`                                                        |
| `prompts/`                     | Agents started by a person      | Launchers. Prettier ignores this folder                                                                   |
| Notion ("Familiarise")         | The owner                       | Business values, legal and strategy                                                                       |

`docs/finance/` is the model. Before writing, read `docs/finance/00-overview/01-money-map.md` and `docs/finance/10-money-in/05-approval-payments.md`.

A start-here page has a short glossary and may end with one line of related issues.

## Words and cast

- **Expert, learner, mentorship.** The older names for these three are retired; `__tests__/schema/retired-words.test.ts` lists them and refuses them outside `docs/`. An organisation member has a role (six values of `OrgRole`) and a persona (`EXPERT` or `LEARNER`).
- **Examples use the seeded people** (check names in `prisma/seedFiles/`), rupees and paise, and times with a zone.
- **What enforces a rule** is usually a constraint or trigger in `prisma/migrations/`, a conditional `updateMany` in a transition helper, a Postgres lease, or a job in `lib/cron/cleanup-registry.ts`.

## Repository or Notion

The table is in the root `README.md`, section "Repo versus Notion".

1. Write a pointer as `value kept in Notion (Familiarise / <section>[ / <page>])`, without the outline number, so renumbering in Notion never breaks it.
2. Never paste a Notion page into a doc, or restate a repository mechanism in Notion beyond a link.
3. To write in Notion, follow `.claude/skills/notion/SKILL.md`. Without access, write the pointer and report it as not verified.
4. A vendor's public plan limits may stay in the repository, with the source URL.
5. The repository is public.

## Rules of this repository

- `docs/decisions/` and `docs/enterprise/70-design-decisions/` are being emptied, domain by domain. Add nothing to them. When a decision there changes, move it to its page.
- 80 to 85 % of a page is the present architecture, and 10 to 15 % the closing `## Deprecated & Superseded Approaches`.
- No ticket-number history in prose or comments (`AGENTS.md` section 1.5).
- A docs pull request changes no code, except a comment's link. It is titled `docs(<domain>): ...`.

## Checks

```bash
# links, cited paths, page length, start-here line numbers
npx tsx scripts/ci/check-docs-drift.ts
npx prettier --write <changed files>
```

- Known old findings and long pages are in `scripts/ci/docs-baseline.json`. A new one fails CI, and the list may only shrink.
- A page not in the list may hold 3,000 words. An exception needs a reason in that file.
- CI does not check the `#heading` part of a link. Search for the heading yourself.
- CI parses every diagram in a changed file. To see one drawn: `npx -y @mermaid-js/mermaid-cli -i <file> -o /tmp/out.svg`.
- Suites that read docs: `git grep -l 'docs/' -- __tests__`.
- After the pull request is open, the Sonar gate must pass: `sonar qg status -p Practitionist_familiarise_web --pull-request <n>`.
- CodeRabbit reviews the pull request. Run its CLI only when it is already installed. Triage: `.claude/skills/workflow/references/pr-comment-triage.md`.
