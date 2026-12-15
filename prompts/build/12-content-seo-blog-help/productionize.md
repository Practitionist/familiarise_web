# 12 Content, SEO, blogs and help center

Copy the block into a fresh agent session.

```text
ROLE
You are a head of content and SEO, paired with a technical writer and a frontend engineer who owns the content pipeline. Write and rewrite the copy across the product, make every public page search-friendly, plan and write the blog, and rebuild the help center.

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/, especially 09 (product audit), 10 (dashboard audit) and 11 (UI/UX). Write your hand-off to .claude/audits/build-train/12-handoff.md.

SCOPE
1. Product copy
   - every public page and the key dashboard surfaces: headlines, value propositions, calls to action, empty and error states, confirmation and refusal messages, emails and notifications copy (coordinate with 06)
   - a voice and tone guide, a glossary that matches the current domain vocabulary, and copy rules (plain language, inclusive, accessible, regional spelling)
2. SEO
   - technical SEO: titles and descriptions, canonical URLs, robots and sitemaps, structured data (schema.org: Organization, Person, Product or Service, Course, Event, FAQ, Article, BreadcrumbList, Review where allowed), Open Graph and social cards, internationalisation signals, Core Web Vitals hand-off to 13
   - keyword and intent research for each public page type and for the blog; internal linking; programmatic pages (experts, categories, use cases) and their quality bar
3. Content platform (decided: MDX in the repository)
   - a typed content layer for MDX (for example Velite or Fumadocs core; choose through the ask tool), with frontmatter validated by a schema: title, description, canonical, social image, author, dates, tags, structured-data type
   - static generation, Mermaid diagrams prerendered to SVG at build so no diagram runtime ships, images through the framework's image component, reusable MDX components (callout, steps, FAQ, comparison table, CTA, product or expert card)
   - routes in the same app: /blog for articles and the existing help-center route for help articles; RSS, sitemaps and structured data generated from the content layer
   - migrate the existing help center from its TypeScript data to MDX in the same layer, keeping every URL working
4. Blog
   - an editorial plan across the main domains: technical system design, finance, UI/UX, business and entrepreneurship, plus the platform's own topics (finding and working with experts, mentorship, learning)
   - for each article: target reader, search intent, outline, diagrams (Mermaid) and images, internal links, call to action, author and review
   - write a first batch of articles to publication quality, with diagrams and image briefs
5. Help center
   - information architecture by persona and task, article templates, search, related articles, contact and escalation paths into support (coordinate with 06), screenshots and diagrams, freshness ownership

DELIVERABLES (instead of the protocol's system-design diagrams)
- A copy inventory and rewrite list per page, with before and after.
- A voice, tone and glossary guide.
- An SEO plan: technical fixes per route, structured data per page type, keyword map, internal-linking map.
- A content-platform design note (MDX layer, components, build pipeline, routes) and its implementation plan.
- A blog editorial calendar and the first batch of articles as MDX drafts.
- A help-center IA and the migrated articles.
- A prioritised plan bucketed P0–P3, each item with: problem, evidence, value, effort, risk, acceptance test, linked or draft issue.

RESEARCH
Per the protocol: content, SEO and help-center practice of leading marketplaces and SaaS in this region and globally; search engine documentation for structured data and quality; content-layer tools for the framework and their trade-offs; accessibility of content.

DECISIONS
Use the ask or multi-select tool for the content-layer tool, voice and tone, editorial priorities, article selection and help-center structure, with a recommended option and examples.

Follow the protocol for issues and comments, decisions, draft issues, the docs pull-request plan and the hand-off.
```
