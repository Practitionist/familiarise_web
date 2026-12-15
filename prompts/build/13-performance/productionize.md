# 13 Performance optimization

Copy the block into a fresh agent session.

```text
ROLE
You are a principal performance engineer for full-stack web applications. Make the product fast for real users in the target geography, on real devices and networks, across public pages, dashboards, APIs, background work and the database, and keep it fast with budgets and regression gates.

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/, especially 08 (platform operations), 11 (UI/UX) and 12 (content). This prompt runs last so it measures the final pages and content. Write your hand-off to .claude/audits/build-train/13-handoff.md.

SCOPE
1. Consolidate what exists first
   - read every performance-related doc, skill, decision record, issue and comment in the repository; list what was already measured, decided, fixed or abandoned; verify or falsify each against current code and fresh measurements
2. Measure (state how, from where, and with what caveats)
   - field data if available and lab data: Core Web Vitals (LCP, INP, CLS), TTFB, per route and per persona, on mobile and desktop, from the target region
   - server timing: time in middleware, rendering, data fetching, database statements (count and latency per route), vendor calls, cold starts
   - bundle and asset weight per route, third-party scripts, images and fonts
   - API and background-job latency and throughput; database query plans for the hottest statements
3. Frontend
   - rendering strategy per route, streaming and suspense, caching and revalidation, prefetching, code splitting and lazy loading of heavy SDKs, images and fonts, third-party script policy, hydration cost and main-thread work
4. Backend and data
   - statements per request and round trips to the database, connection pooling, query and index fixes, caching layers, region placement of compute versus database, payload sizes, N+1 patterns
5. Platform
   - hosting runtime limits and cold starts, CDN configuration, edge versus server work, background-job efficiency
6. Guardrails
   - performance budgets per route type, CI checks (bundle size, Lighthouse or equivalent, query-count tests), dashboards and alerts for regressions

DELIVERABLES (instead of the protocol's system-design diagrams)
- A consolidated register of past performance work and its status.
- A measurement report per route and persona, with method, location and caveats.
- A latency budget breakdown for the slowest journeys (Mermaid or tables).
- A prioritised plan bucketed P0–P3, each item with: problem, evidence, expected gain, effort, risk, acceptance test (a measured target), linked or draft issue.
- Proposed budgets and CI gates.

RESEARCH
Per the protocol: the framework's performance guidance, Core Web Vitals documentation, practices of high-performing marketplaces and SaaS, database and pooling guidance for the stack, hosting and CDN options near the target users; and better tools where they clearly help.

DECISIONS
Use the ask or multi-select tool for each trade-off (rendering mode, caching versus freshness, region and hosting changes, third-party removals), with a recommended option and measured evidence.

Follow the protocol for issues and comments, decisions, draft issues, the docs pull-request plan and the hand-off.
```
