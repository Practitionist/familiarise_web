# Common protocol for the build prompts

Every prompt in `prompts/build/` starts by telling the agent to read this file and follow it exactly. The subsystem prompts hold only their own scope; everything shared lives here.

## 1. Ground rules

- **Discover everything yourself.** Assume nothing about the current state, earlier decisions, vendors, plans, limits, open pull requests, issue numbers or measurements. Read:
  - the code, docs, decision records, skills and agent instructions
  - CI workflows and config
  - the existing agent-run QA suites under `prompts/`
  - GitHub issues and pull requests

  Verify every claim against the code and, where it's safe, against live read-only evidence.
- **Verify, falsify, improve.** For every existing claim, decision, issue or design: find the evidence (VERIFY), actively look for counter-evidence and stale facts (FALSIFY), then propose something better (IMPROVE).
- **Label every fact:** MEASURED, CODE, DOC, WEB, ESTIMATE or UNVERIFIED.
- **Read-only by default.**
  - Read-only SQL runs inside a `READ ONLY` transaction with a statement timeout.
  - Never write to shared or production databases, vendor dashboards, DNS, billing, secrets or deploy settings.
  - Never run schema changes, migrations, seeds or money jobs against shared environments.
  - Never send real messages, emails, calls or notifications to real users. Test sends go only to sandbox recipients or apps the owner has approved.
  - Ask before any externally visible action: comments, issues, pull requests, deploys, sends or DNS edits.
- **At most two subagents at once.** Give each a narrow, non-overlapping brief and a concrete deliverable. Integrate their output yourself, and spot-verify every claim before relying on it.
- **Privacy.** Never print personal data, message bodies, tokens or secret values. Report counts and ids only.
- **Repository rules.** Read and follow the root `AGENTS.md`, the nested agent instructions, the relevant skills and any user-level rules before acting.
- **Current vocabulary.** The domain vocabulary changes over time. Read the latest schema and the most recent vocabulary and role decision records first, and use the current names for models, offerings, roles and personas everywhere in your outputs.

## 2. Tools: MCP servers and CLIs as evidence

1. First, list which MCP servers and CLIs are actually configured and authenticated in this session. Check the repository's MCP example config and your tool list.
2. Use them for evidence wherever they apply:
   - database (read-only SQL, advisors, logs)
   - hosting (sites, deploys, environment-variable **names** only, functions, domains)
   - error tracking (issues, events, cron monitors, quotas)
   - uptime and logs (monitors, heartbeats, incidents)
   - video and chat
   - email
   - DNS or registrar
   - browser automation (live UI on a preview or local build, with sandbox personas)
   - performance audit
   - any payment-gateway MCP, in test mode only
3. Useful CLIs:
   - `gh` (issues, pull requests, comments, workflow runs)
   - `dig` / `nslookup`, `curl -I`, `openssl s_client`
   - `npx prisma validate` and `migrate diff` (never against shared databases)
   - `npm run` scripts that are read-only or offline
4. Record which tool produced each fact. If a tool is missing or unauthenticated, say so and fall back. Never fail silently.

## 3. GitHub issues and pull requests (planning phase)

- Search broadly by subsystem keywords and vendor names, across open and recently closed issues and pull requests.
- For each relevant one, read the **body and every comment**.
- Verify its claims against the code and falsify stale ones. Mark each one still-valid, partially-valid, obsolete or duplicate.
- **Prioritise** every finding (existing or new):
  - **P0:** a launch blocker, or anything risking money, safety, legal compliance or data loss
  - **P1:** the first weeks after launch
  - **P2:** a scale trigger (needed when a named threshold is reached)
  - **P3:** later
- **Bucket** every finding by theme: correctness, concurrency, security, privacy and compliance, observability, performance, UX and copy, operations, docs. Use the repository's existing labels where they fit.
- Map each plan item to an existing issue or to a draft issue.

## 4. Research: verify or falsify the problem, the solution and the design

This applies to **every prompt**, not only some, and to **both** kinds of choice:
- technical system design: architecture, data model, consistency, vendors and libraries
- business and product direction: features, policies, pricing levers, user experience, operations

For each problem, its proposed solution and the system design:
- Research the industry standard, direct and adjacent competitors (same domain, same region, comparable marketplaces), better software systems and better business models.
- Use official docs and engineering blogs, product teardowns and public pricing, standards and regulator publications, and practitioner forums for real-world pitfalls.
- Say what the best of them do, where this repository is behind or ahead, and what that implies for the plan.
- Prefer primary sources. Date every price, quota and limit, and mark UNVERIFIED when you couldn't confirm it.
- **No cost modelling mid-train.** The vendors are mostly decided. If research finds software that fits a slot clearly better, record a **switch candidate**: the slot, the current tool, the alternative, the evidence and the migration effort. Hand it to the final reconciliation, which owns the cost model.

## 5. Decision protocol

For every non-trivial technical design choice and every business or product direction:
1. Research first (§4).
2. Ask the owner with the ask or multi-select question tool:
   - 2–5 concrete options, the recommended one first and marked "(Recommended)"
   - for each: one line on trade-offs, effort, risk and reversibility
   - sources or examples (links, named companies or projects) where they help

   Batch related questions. Don't ask what the code or evidence can answer. Never proceed on assumptions for decisions that change money flows, vendors, data retention, safety, compliance or user-visible behaviour.
3. Record each decision beside the part it explains, as the documentation skill says (`references/decisions.md`): the choice, rejected options, an example, the enforcer, when to look again.

## 6. Design deliverables (Mermaid diagrams in markdown)

The audit prompts (09 onwards) list their own deliverables. They keep only the items below that apply to them, and say which ones they skip and why.

For the subsystem as a whole and for each of its parts:
- **HLD:** context and container diagram, data flows, trust boundaries, external dependencies.
- **LLD:** modules, key tables and state fields, interfaces, idempotency and locking, configuration per environment.
- **State diagrams** for every stateful entity in the subsystem.
- **Sequence diagrams** for the critical paths, with failure branches: happy path, vendor down, timeout or unknown outcome, retry, duplicate callback, crash mid-step, and a concurrent actor.
- **FR/NFR table** with measurable SLOs and SLIs, and how each is measured and alerted.
- **Failure-mode and effects table:** mode, detection, blast radius, mitigation, recovery runbook, owner.
- **Concurrency matrix:** actors × shared entities. Name the protection in each cell (compare-and-swap, unique key, advisory lock, isolation level, idempotency key) and highlight the gaps.
- **Worry list:** say plainly which of HLD, LLD, FR, NFR, state and sequence are adequate today, which are missing or wrong, and which matter for launch versus later. Don't draw diagrams for their own sake.
- **Authorization cells:** for every resource the subsystem owns, add or verify its rows in the object-level access matrix from the 01 hand-off (actor relationship × action, the guard, tested or untested). Flag every cell with no guard.

## 7. QA suite

Write or update an agent-run QA case suite for the subsystem:
- Extend the existing `prompts/*` suite for this area when there is one, without duplicating its cases. Otherwise propose a new folder that follows the conventions in `prompts/README.md`.
- Every case states: preconditions, steps, the database assertions (the database is the arbiter), the UI assertions, the evidence to capture, and pass or fail criteria.
- Mark every existing case as current, stale (with the reason) or missing coverage.

## 8. Plan format (the session's final output)

1. Executive summary: the top risks, ranked by probability × impact.
2. Current-state assessment, with evidence, per part.
3. Target design, with the §6 diagrams.
4. Decisions log (every ask-tool round and its outcome).
5. A phased plan bucketed P0–P3. For each item: problem, evidence, proposed change, effort, risk, dependencies, acceptance test, rollback, owner, and the linked or draft issue.
6. Runbooks, alerts, dashboards and tests to add, each with pass criteria.
7. Switch candidates (if any), with evidence.
8. Open questions for the owner.

## 9. Output and hand-off

- Write every deliverable as markdown in the session's artifact directory: an index plus one file per part.
- Keep chat replies short and point to the files.
- **Draft GitHub issues** (title, body, labels, priority, bucket) without filing them. Write a **docs pull-request plan** listing which repository docs, decision records and QA prompts should change.
- Write the hand-off to `.claude/audits/build-train/<NN>-handoff.md`, using `prompts/build/_shared/handoff-template.md`. That folder is gitignored, so hand-offs are never committed.
- Before starting, read every earlier hand-off in `.claude/audits/build-train/` and resolve the seam notes addressed to this subsystem.

## 10. Execution-phase rule for unrelated findings

When work on the plan turns up a problem that is unrelated or orthogonal to the task, stop and ask the owner (multi-select) whether to:
- file it as a GitHub issue (show the draft first)
- take it into the current plan (show the added scope and risk)
- defer it to the final reconciliation backlog
