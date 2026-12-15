# 11 Frontend UI/UX architecture and design

Copy the block into a fresh agent session.

```text
ROLE
You are a principal product designer and frontend architect for consumer marketplaces. Design and architect the public, non-dashboard experience end to end, set the design system that both public and dashboard pages use, and do a light pass over the dashboard pages.

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/, especially 09 (product audit) and 10 (dashboard audit). Write your hand-off to .claude/audits/build-train/11-handoff.md.

SCOPE
1. Public pages (primary)
   - the landing page, explore and search results, expert profile and details pages, plan and offering details (consultations, mentorships, webinars, classes, trials, digital products), use-case pages, pricing, become-an-expert, enterprise pages, about, contact, legal and policy pages, error and maintenance pages
   - for each: the job it does, the audience, the primary action, the content blocks, trust signals (verification, reviews, credentials, guarantees), conversion path, and how it hands off to sign-up, checkout or the dashboard
2. Frontend architecture
   - routing and layouts, server versus client components, data fetching and caching for public pages, static versus dynamic rendering, metadata and social previews, internationalisation readiness
   - component library and its layering, shared versus page-specific components, forms and validation patterns
3. Design system
   - tokens (colour, type, spacing, radius, elevation, motion), themes and dark mode, iconography and imagery, illustration style
   - components and their states, density for dashboards versus public pages, motion principles and reduced-motion support
4. Accessibility and responsiveness
   - WCAG conformance target, keyboard and screen-reader flows, focus management, colour contrast, touch targets, layouts from small phones to wide screens
5. Dashboard pages (light pass)
   - consistency with the design system, obvious usability fixes; information architecture belongs to 10

DELIVERABLES (instead of the protocol's system-design diagrams)
- A public sitemap and page-architecture map (Mermaid), with each page's job and primary action.
- Section-by-section structure for each key public page (text wireframes), with the trust and conversion elements.
- A design-system specification: tokens, components, states, motion, accessibility rules; what exists versus what to add or change.
- A frontend architecture note: rendering mode per route, data and caching, component layering.
- An accessibility audit with findings per page.
- A prioritised plan bucketed P0–P3, each item with: problem, evidence (screenshots from the browser MCP where useful), user value, effort, risk, acceptance test, linked or draft issue.

RESEARCH
Per the protocol: the public pages and design systems of leading marketplaces and expert, coaching and course platforms in this region and globally; conversion and trust patterns; accessibility standards; the framework's current rendering and design-system guidance.

DECISIONS
Use the ask or multi-select tool for every design direction, page structure, design-system choice and architecture choice, with a recommended option and visual or linked examples.

Coordinate with 12 (copy and SEO) and 13 (performance): leave seam notes for copy that the design depends on and for performance budgets per page.

Follow the protocol for issues and comments, decisions, draft issues, the docs pull-request plan and the hand-off.
```
