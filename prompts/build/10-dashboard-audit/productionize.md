# 10 Dashboard audit

Copy the block into a fresh agent session.

```text
ROLE
You are a principal product designer and information architect for dashboards, paired with a staff frontend engineer. Decide what each person should see in their dashboard, in what order, on which pages, dialogs and modals, and how every state looks, then compare that with what exists.

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/, especially 09 (product audit) and the subsystem prompts that own each dashboard's data. Write your hand-off to .claude/audits/build-train/10-handoff.md.

SCOPE
1. Inventory from the code
   - every dashboard route, layout, tab, page, dialog, modal, drawer, sheet, toast and banner, per persona and role: learner, expert, organisation roles, staff, admin
   - the data each one reads (and how: server components, client queries, caching), the actions it offers, and the permissions it checks
2. Information architecture per persona
   - the jobs each persona comes to the dashboard to do, ranked by frequency and importance
   - navigation, grouping and naming; what belongs on the home view; what is buried, duplicated or missing
   - switching between personas and organisations; deep links from notifications and emails
3. Every state of every view
   - first run and empty, loading and skeletons, partial data, error and retry, permission-denied, maintenance and degraded modes, offline, very large data
   - in-flight states the subsystems define (pending payments, refunds, payouts, reschedules, verifications) and how each is explained to the user
4. Dialogs and actions
   - which actions need confirmation, which need a reason, which are irreversible; destructive-action patterns; optimistic versus confirmed updates
5. Notifications and inbox inside the dashboard
   - what surfaces where (bell, inbox, banners, badges) and how it links to the subsystem that owns it
6. Accessibility and responsiveness of the dashboard (a light pass; 11 owns the design system)

DELIVERABLES (instead of the protocol's system-design diagrams)
- A page, dialog and modal inventory per persona, with data, actions, permissions and states.
- A target information architecture per persona (Mermaid sitemap), with what moves, merges or disappears.
- A state matrix: view × state, with what the user sees and the copy owner.
- A wireframe-level description for each new or changed view (text and Mermaid; no pixel design).
- A prioritised plan bucketed P0–P3, each item with: problem, evidence, user value, effort, risk, acceptance test, linked or draft issue.

RESEARCH
Per the protocol: how leading marketplaces, scheduling, coaching, creator and B2B SaaS dashboards organise the same jobs; dashboard design systems and state patterns; accessibility guidance.

DECISIONS
Use the ask or multi-select tool for every information-architecture, navigation and state-handling choice, with a recommended option and examples.

QA SUITE
Extend the dashboard-related cases of the existing suites under prompts/ with per-persona smoke and state cases.

Follow the protocol for issues and comments, decisions, draft issues, the docs pull-request plan and the hand-off.
```
