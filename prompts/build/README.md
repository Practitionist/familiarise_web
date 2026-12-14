# prompts/build/: subsystem productionization prompts

A numbered train of copy-paste prompts. Each one has a fresh agent session productionize one subsystem:
1. inventory it from the code, using the configured MCP servers and CLIs as evidence
2. read the relevant GitHub issues and their comments, verify or falsify them, and bucket them P0–P3
3. research how competitors and better systems solve each problem
4. ask the owner about every decision, with a recommended option
5. produce HLD, LLD, FR/NFR, state and sequence diagrams, a failure-mode table and a concurrency matrix
6. update the QA suite and draft issues
7. write a phased plan and a hand-off for the next session

The prompts name no issue numbers, pull requests or measurements on purpose; each session discovers the current state itself.

## Run order

Run one prompt per fresh session, in order, never in parallel. `00-orchestrator` tells you what to run next, gates between sessions and reconciles everything at the end.

| # | Folder | Subsystem |
| --- | --- | --- |
| 00 | [00-orchestrator](00-orchestrator/orchestrate.md) | Runs the train, gates between sessions, and does the final reconciliation (cross-subsystem priorities, dependency graph, the cost model, the launch plan) |
| 01 | [01-auth-security-onboarding](01-auth-security-onboarding/productionize.md) | Sign-in methods (password, codes, passkeys, social OAuth, enterprise SSO), two-factor, sessions, authorization matrices (B2C object-level and the platform, organisation and back-office axes), platform security, privacy rights, onboarding, expert verification, profiles, explore, search and SEO |
| 02 | [02-booking](02-booking/productionize.md) | Offerings (consultations, mentorships, webinars, classes, trials), availability, scheduling, booking lifecycle, seats and waitlists, collaborators (booking side), reminders (triggers) |
| 03 | [03-finance](03-finance/productionize.md) | Payments, refunds, disputes and chargebacks, clawbacks, earnings and payouts, referrals, discounts, GST and TDS, regulatory posture, ledger, reconciliation, in-flight states |
| 04 | [04-booking-finance-integration](04-booking-finance-integration/productionize.md) | The seam: every booking event that moves money and every money event that changes a booking, the interleaving matrix, collaborators (money side), cross-subsystem invariants |
| 05 | [05-content](05-content/productionize.md) | Digital products, documents for review, session recordings (from storage onwards), storage, signed URLs, moderation, erasure |
| 06 | [06-communication](06-communication/productionize.md) | Chat and video (including recording capture), support, feedback and reviews, notifications, email, sending domains and DNS, newsletter and waitlist |
| 07 | [07-enterprise](07-enterprise/productionize.md) | Organisation lifecycle and tenancy, membership and SSO, programs and contracts, organisation money, outbound webhooks, the operator workspace |
| 08 | [08-platform-operations](08-platform-operations/productionize.md) | Hosting and environments, background-job machinery, webhook plumbing, observability, maintenance mode, CI/CD, data lifecycle, platform-wide admin tooling |
| 09 | [09-product-business-audit](09-product-business-audit/productionize.md) | Feature inventory per persona, jobs to be done, business model and levers, competitors, funnels and growth loops, roadmap and kill list |
| 10 | [10-dashboard-audit](10-dashboard-audit/productionize.md) | What each persona sees and in what order: pages, dialogs, modals, every state, information architecture, in-dashboard notifications |
| 11 | [11-frontend-ui-ux](11-frontend-ui-ux/productionize.md) | Public page architecture and design (landing, explore, details, use cases, pricing, legal), the design system, accessibility, a light dashboard pass |
| 12 | [12-content-seo-blog-help](12-content-seo-blog-help/productionize.md) | Product copy, technical and content SEO, an MDX content layer, the blog (system design, finance, UI/UX, business), the help center migrated to MDX |
| 13 | [13-performance](13-performance/productionize.md) | Consolidates past performance work, then measures and fixes Core Web Vitals, server timing, bundles, data fetching and database round trips, with budgets and CI gates |

## Shared files

| File | Purpose |
| --- | --- |
| [_shared/common-protocol.md](_shared/common-protocol.md) | The rules every prompt follows: ground rules, tools, GitHub issues and P0–P3 buckets, research, decision protocol, deliverables, QA suite, plan format, output, and the rule for unrelated findings during execution |
| [_shared/handoff-template.md](_shared/handoff-template.md) | What each session writes for the next one, in `.claude/audits/build-train/` (gitignored) |

## Seams between prompts

```mermaid
flowchart LR
    A["01 auth"] --> B["02 booking"]
    B --> S["04 seam"]
    F["03 finance"] --> S
    B -- "documents, recordings" --> C["05 content"]
    M["06 communication"] -- "recording capture" --> C
    B -- "reminder triggers" --> M
    F -- "organisation billing" --> E["07 enterprise"]
    S -- "organisation-funded bookings" --> E
    P["08 platform operations"] -. "machinery for every subsystem" .- A
```

- **Recordings:** 06 owns capture and the provider's webhooks; 05 owns storage, retention, playback and deletion.
- **Collaborators:** 02 owns the booking side; 04 owns the money side.
- **Growth:** referral money is in 03; newsletter and waitlist are in 06.
- **Back office:** each subsystem owns its consoles; 08 owns platform-wide admin tooling.
- **Cost model:** only in the 00 final reconciliation. Sessions record switch candidates instead.
- **Authorization:** 01 builds the B2C object-level matrix and checks the platform and back-office axes; 02–06 add the cells for their own resources; 07 verifies the B2B organisation matrix.
- **Research everywhere:** every prompt researches competitors, better systems and better business models for both technical and product choices (protocol §4).
- **Audits build on the subsystems:** 09–13 read the 01–08 hand-offs instead of redoing them; 13 runs last so it measures the final pages.
