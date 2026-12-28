---
title: Public pages and discovery
type: reference
band: 30-programs-and-lifecycle
audience: engineers changing a public organisation page, a plan list or the sales form
status: live
last-reviewed: 2026-12-25
---

# Public pages and discovery

What of an organisation is public, who sees its plans, and where sales enquiries go. An organisation has no separate catalogue table: its catalogue is its own consultation, mentorship, webinar and class plans (and digital products) with `organizationId` set.

Two gates work independently. Look for what decides whether the organisation appears, and what decides whether a plan does.

```mermaid
flowchart TB
  accTitle: The organisation gate and the plan gate
  accDescr: An organisation is listed only if it is public, active and not deleted. A plan is listed only if its visibility is public, it is on sale and its expert is verified. An organisation-only plan is for members.
  O["Organisation"] --> G1{"isPublic, ACTIVE,<br/>not deleted?"}
  G1 -->|"no"| H["not listed,<br/>page is 404"]
  G1 -->|"yes"| L["directory and<br/>organisation page"]
  P["Organisation plan"] --> G2{"Not archived, published,<br/>expert verified?"}
  G2 -->|"no"| X["hidden"]
  G2 -->|"yes"| V{"visibility"}
  V -->|"PUBLIC or<br/>ORG_AND_PUBLIC"| M["marketplace and<br/>member catalogue"]
  V -->|"ORG_ONLY"| S["active members only"]
```

## The organisation directory and page

`Organization.isPublic` is the only opt-in, and only an `OWNER` sets it. A sponsor that hosts nobody may appear, so a B2B client's confidentiality rests on leaving the switch off. `canHost` and `ENABLE_HOST_ORGS` are not conditions, because the flag stops any organisation from getting `canHost`, which would empty the directory.

A listed organisation appears in the directory only when there is something to book: a listed expert with a bookable plan, or a plan or product of its own. Its own page works either way, says so when there is nothing, and is then `noindex`.

| Surface                                       | What it shows                                                                                                                                                                                                            |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/explore/enterprise/organisations`           | **Colleges and academies.** Eight rows at a time: what can be booked, the lowest call price and up to four people. Search, filters and sort from 12 listed organisations; the type filter only when two types are stored |
| `GET /api/organizations/public` (no sign-in)  | The same list. `search` (name, description, industry, people, fields, plan titles), repeatable `type`, `book` (call, mentorship, class, webinar, product), `sort` (best, people, az), `page` and `limit` (8, maximum 50) |
| `/explore/enterprise/organisations/[orgSlug]` | Branding, a website only if it is `http(s)`, every verified expert member, every own plan with its teacher and next start date, and the organisation's products                                                          |

The rules the two pages share:

- **A person's price** is the cheapest one-to-one call a visitor can book with them (published, public, not archived), whoever owns the plan (`cheapestCall`).
- **An own plan** is listed only if its expert, when it has one, is verified and not deleted (`lib/data/organisation-public-query.ts`).
- **Members.** Both pages are cached for everyone, so the member strip and the "Open My Program" button are read in the browser and shown only to a `LEARNER` at a sponsoring organisation (`canOpenMyProgram`).
- **Three different states.** Nothing listed at all is **Opening soon**; filters that match nothing offer to clear them; a failed read offers **Try again**.

The directory is ranked in memory from one joined read of at most 500 organisations. Both pages are cached for 300 seconds and a change to the organisation or its plans purges them.

The expert directory shows a "hosted by" badge for an expert's oldest active expert membership at a public, active host.

## Plan visibility

| `visibility`     | Marketplace and public lists | Members of the organisation |
| ---------------- | ---------------------------- | --------------------------- |
| `PUBLIC`         | Yes (the default)            | Yes                         |
| `ORG_AND_PUBLIC` | Yes                          | Yes                         |
| `ORG_ONLY`       | No                           | Yes                         |

`lib/api/plans/visibility.ts` is the one place that says which values are public (`MARKETPLACE_VISIBILITY`). Every public list composes it, with `eventPlanDiscoverableWhere()` (not archived) or `oneOnOnePlanDiscoverableWhere()` (also published). An organisation's own catalogue must not use these filters, since it reads its own members-only plans. A dropped filter on a public list would leak a tenant's private catalogue.

**Detail pages** are reached by id, so they gate on their own (`canViewPlanDetail`, and the by-id APIs the same way). A draft, archived, or unverified or deleted expert's plan is a 404 to everyone but its expert, who can preview it. A public plan is open to anyone, and an `ORG_ONLY` plan to an `ACTIVE` member.

**The member catalogue** on **My Program** lists the organisation's plans that are not archived, members-only ones included, with a verified expert (or, for a webinar or class, none) and, for consultation and mentorship, published. Only a member with the `LEARNER` persona at a sponsoring organisation sees it. A host-only organisation has no listing for its members-only plans, so a member reaches one only by its direct link.

**Unverified experts.** A plan whose expert is not verified, or is deleted, is left out of public lists, the `/explore/programs` sections and the member catalogue. An organisation's invited experts are therefore verified by the platform before its members can book them ([who can be booked](../../booking/02-event-types-and-validation.md)). A collaborator who is not verified is likewise left off a plan's public team list ([collaborator permissions](../../collaborators/02-permissions-and-roles.md)).

**Reviews.** The reviews of an `ORG_ONLY` plan, of any kind including a trial's, show on the plan's own page to those who pass its gate, and on no expert-level public surface (`PUBLIC_REVIEW_WHERE` in `lib/reviews-plan.ts`). The expert's published score still counts them, so narrowing a plan cannot bury a rating. An archived plan's reviews stay on the expert's pages ([reviews](../../reviews/01-architecture.md)).

**Digital products** an organisation owns are always `PUBLIC`. They are listed only while `ENABLE_HOST_ORGS` is on and the organisation is `ACTIVE` and hosting, on the organisation's page and `/explore/products` with the organisation as seller, and never on an expert's page ([digital products](../../digital-products/01-architecture.md)).

**Withdrawing a plan** archives it and never deletes it, because a plan delete would cascade into bookings and payments. The Catalog panel restores it, unless its expert is no longer active there ([expert lifecycle](03-expert-lifecycle.md)).

## Sales pages and enquiries

The public sales pages are `/enterprise` and its `team-training`, `corporate-mentorship`, `institutions`, `funding`, `security` and `demo` pages. None lists a private sponsor. The demo form and the contact form (`/contactus`) post to `POST /api/contact`.

| Rule            | Behaviour                                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rate limit      | Five requests an hour per IP address                                                                                                              |
| Bots            | A filled hidden field gets the success reply and nothing happens. A Turnstile token is required in production, and a check that cannot run is 503 |
| What opens lead | Only the `enterprise` and `team-training` categories. The `Lead` is saved before the e-mail                                                       |
| Repeats         | One lead per identical submission per UTC day (`Lead.submissionKey`)                                                                              |
| Grievance       | The `grievance` category opens a support case instead of a lead                                                                                   |

A lead then moves through these states by `PATCH /api/admin/leads/[leadId]`, which only an `ADMIN` may call (`leads.manage`). Look for where it can be lost.

```mermaid
stateDiagram-v2
  accTitle: LeadStatus
  accDescr: A lead moves from new to contacted to qualified, then is won or lost. New and contacted leads can be lost early. Won and lost are final.
  [*] --> NEW: enquiry
  NEW --> CONTACTED
  CONTACTED --> QUALIFIED
  QUALIFIED --> CLOSED_WON
  NEW --> CLOSED_LOST
  CONTACTED --> CLOSED_LOST
  QUALIFIED --> CLOSED_LOST
  CLOSED_WON --> [*]
  CLOSED_LOST --> [*]
```

Only a move to `CLOSED_LOST` needs a reason. The move is compare-and-set on the status the operator saw, so two operators cannot advance one lead past each other (409 `LEAD_NOT_CLAIMABLE`), and each writes a `lead.transition` audit row. `CLOSED_WON` creates no organisation, contract or entitlement.

**Example.** Suppose a prospect sends the demo form for a team of fifty at 10:00 IST on Tuesday 12 January 2027. A lead is saved as `NEW` with the demo answers appended to its message, and staff are e-mailed. Sending the same form again that UTC day adds no lead. An admin moves it to `CONTACTED`, then `QUALIFIED`, then `CLOSED_LOST` with a reason.

## Where in code

| What                  | Where                                                                                                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Directory             | `lib/data/explore-organisations.ts`, `lib/explore/organisation-directory.ts`, `app/api/organizations/public/route.ts`                                       |
| Organisation page     | `app/explore/enterprise/organisations/[orgSlug]/org-reader.ts`, `lib/explore/organisation-page.ts`                                                          |
| Plan gates            | `lib/api/plans/visibility.ts`, `lib/data/plan-viewable.ts`, `lib/profiles/public-profile.ts`                                                                |
| Member catalogue      | `lib/data/org-member-catalog.ts`, `app/dashboard/organization/[orgId]/my-program/page.tsx`                                                                  |
| Withdraw and restore  | `app/api/organizations/[orgId]/catalog/route.ts`                                                                                                            |
| Sales pages and leads | `lib/navigation/public-nav.ts`, `lib/navigation/public-chrome.ts` (dark-header routes), `app/api/contact/route.ts`, `app/api/admin/leads/[leadId]/route.ts` |

## Deprecated & Superseded Approaches

- **The `OrganizationPlan` model and `/catalog` as its own catalogue.** They were folded into the four plan types; do not bring the model back.
- **A directory gated on `canHost`,** which left it empty while hosting was off, and cursor pagination.
- **Industry, size and capability filters** on the public directory, and an organisation page capped at six plans and twelve experts.
- **Detail pages with no filter,** which showed `ORG_ONLY` and archived plans to anyone holding the id.
