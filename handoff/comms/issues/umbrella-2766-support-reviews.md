# Support, feedback and reviews: production backlog, in priority order

Audit of 15 December 2026 against `dev` at `16319870b`, read-only queries on the dev database, and every open issue in this area with its comments. It replaces the 13 November list, which said "0 P0"; that is no longer true. Issue text was treated as a claim and checked in code; the priorities below are the audit's, not the issue labels.

## Verdict

- **Support: a simplification pass, not a rewrite.** Keep the single case table and its one creation path, compare-and-set transitions, immutable decisions with supersede, the refund door (serializable quote, send after commit, dedupe key: double refunds and over-refunds are blocked), payout holds through the earnings domain, and the audited chat grant. What needs work is the legal edge and the assumption that a second admin exists. `lib/support` is about 18,700 lines, two to three times what a one-admin team needs.
- **Feedback and reviews: partial rewrite of eligibility and the public surfaces.** Keep the review key, the append-only revision trail, the author and moderation removal actors, recompute inside the mutation's transaction, and the expert inbox. Rewrite who may review, delete the copying of reviews onto co-presenters, and fix every public read.

## One dated item

The Consumer Protection (E-Commerce) (Amendment) Rules, 2026 (G.S.R. 789(E), notified 9 September 2026) take effect on **1 January 2027**. They require a published landline and mobile number for customer care and for the grievance officer, a copy of the complaint as recorded, and joining the National Consumer Helpline convergence process. The officer's name and phone are empty in `lib/company.ts` today.

## Owner decisions (15 December 2026)

Support:
1. Publish the officer's name, a virtual landline and a mobile; start helpline onboarding now.
2. With one admin, an appeal is decided by logged self-review; the decision letter names the outside routes. The independent-reviewer rule returns when a second admin exists.
3. Privacy complaints become support cases in a Privacy category; the separate table is dropped later.
4. The automatic receipt is the legal acknowledgement; the human first reply is an internal business-hours target.
5. Co-presenters lose access to learners' case threads; staff use evidence requests.
6. Case text and decisions are kept 3 years, attachments 1 year, with legal hold extending both (counsel to confirm).
7. Before launch: remove the second-admin gates, make Resolve need a customer-facing reason, keep follow-ups on resolved cases visible. The single "Needs you" inbox is filed for later.

Reviews:
1. Only engagements paid above zero and not fully refunded count toward a score; free and refunded reviews stay visible with a tag.
2. The copying of group reviews onto co-presenters is deleted.
3. One person score across products plus a score per class or webinar plan, each shown after 5 distinct reviewers.
4. Reviewers show as first name and initial, no photo unless they opt in; erasure deletes the words and keeps an anonymous star.
5. Before launch: newest-first paged list with a star breakdown, the visibility rule on every public read, no invented text, a policy page that matches the code, a learner "My reviews" page with withdraw, reporting by any signed-in user, and a notice to the author on a staff takedown. A review request by email is filed for later.

Every pull request states what a host, a co-host or co-instructor, a moderator collaborator, an organisation owner or maintainer, an organisation member and an individual buyer can see and do after the change, and tests one collaborator case and one organisation case.

## Work, in order

| Order | Pull request | What it does | Issues |
|---|---|---|---|
| P0, by 1 Jan | Grievance officer | Officer and customer-care numbers from one place; a test that fails while they are empty; a complaint copy for every complainant | Closes #2288; part of #3144 |
| P1 | Support for one admin | Logged self-review on appeals; admin counting and the second approver removed, replaced by caps, the audit log and a daily large-action digest | Closes #2572 |
| P1 | Privacy complaints | A Privacy category on the case table with receipt, reference and the monthly report | Part of #3144 |
| P1 | Reviews integrity | Paid, not fully refunded eligibility with tags; the co-presenter copying, its column and the dead edit route deleted | Part of #3486, #1558 |
| P1 | Reviews public surfaces | The list, visibility, identity, policy page, "My reviews", open reporting, takedown notice | Part of #3486, #3144 |
| P2 | Support operating fixes | Resolve needs a note sent in the same transaction; follow-ups visible; reply cap raised; receipt is the acknowledgement; Turnstile fails closed in production; co-presenter access removed; retention 3 years and 1 year | Closes #2029; part of this issue |
| P2 | Review score model | The person score and the per-plan score; class and webinar pages show their own reviews | Part of #3486, #3485 |
| P2 | Erasure completeness | Review text, replies and revisions erased, the star kept | Part of #3144 |

## Findings no issue covered

| P | Finding | Where |
|---|---|---|
| P0 | Grievance landline and mobile are required from 1 January 2027 and are empty | `lib/company.ts` |
| P1 | With one admin, an appeal of that admin's own decision can never be decided or closed | `lib/support/case-actions.ts`, `lib/support/case-service.ts` |
| P1 | Privacy complaints are saved to a table no staff screen shows, with no reference, receipt or clock | `app/api/compliance/grievances/route.ts` |
| P1 | Group reviews are copied onto every co-presenter's profile and never removed | `lib/reviews.ts` (`fanOutGroupSessionReviews`) |
| P1 | A 1:1 review needs no payment, and refunded sessions still count | `lib/reviews.ts` (`loadReviewableAppointments`) |
| P1 | The reviews policy page promises things the code does not do | `app/(pages)/reviews-policy/page.tsx` |
| P2 | A customer can send only 5 replies an hour across all cases | `app/api/support/cases/[caseId]/messages/route.ts` |
| P2 | A customer reply on a resolved case does not appear in "needs reply" | `lib/support/inbox-query.ts` |
| P2 | Staff can resolve with no explanation to the complainant | `lib/support/case-patch.ts` |
| P2 | Co-presenters read, and are emailed, learners' non-sensitive case messages | `lib/support/case-access.ts`, `lib/support/case-service.ts` |
| P2 | Turnstile is silently off when its keys are missing in production | `lib/turnstile.ts` |
| P2 | Every public grievance is HIGH with an 8-hour human target on a 24/7 clock; the receipt does not count | `lib/support/sla.ts`, `app/api/contact/route.ts` |
| P2 | Evidence is purged 180 days after closure; a consumer can file for 2 years | `lib/support/evidence-retention.ts` |
| P2 | A staff takedown of a review tells the author nothing | `app/api/staff/moderation/reviews/[reviewId]/route.ts` |
| P2 | Only the reviewed expert or an organisation admin can report a review | review report route |
| P2 | Reviewers' full name and photo are public by default | `publicReviewSelect` |
| P2 | The group score gate (5 events of 5 responses) is effectively unreachable | `lib/reviews.ts` |
| P3 | The public grievance form can commit a case and then answer 502, so a retry duplicates it | `app/api/contact/route.ts` |
| P3 | Two review-moderation models (expert reviews and product reviews) | `lib/digital-products/reviews.ts` |

## Triage of open issues

Problem: legit, partly, fixed (already in code), stale, or rejected. Solution: correct, partial, redesign (needs a different design), or n/a.

| Issue | Claim | Problem | Solution | P | Goes to |
|---|---|---|---|---|---|
| #2288 | Grievance officer name and phone blank | legit, now dated | partial: email-only is no longer an option | P0 | grievance officer |
| #3144 | System audit and readiness tracker | legit | correct | P0 to P3 | this list |
| #2572 | Remove second-admin and maker-checker gates | legit, not done; it missed the appeal rule | correct | P1 | support for one admin |
| #2410 | Owner launch gates | partly stale: the DDL is in the baseline and the two-admin proof contradicts #2572 | partial | P1 | trim to the Stream role downgrade and the refund and hold proofs |
| #3486 | Feedback and reviews gaps | legit; the "how reviews work" page already exists but is wrong | correct | P1 to P4 | reviews pull requests |
| #1558 | Shared review command layer, org quality release | the unique key is fixed; the command layer is over-engineering now | partial | P3 | delete the dead route, share one revision helper |
| #2065 | Turnstile and recipient cap on the grievance form | fixed for the form; fails open without keys | correct | P2 | support operating fixes |
| #2284 | Live bucket limits; audio and video evidence later | partly done | correct | P2 owner check | open |
| #2029 | Confirm Resolve; Reopen restores the prior status | legit; restoring ESCALATED is pointless | partial | P2 | support operating fixes |
| #2563 | Attendance follow-ups: auto case, payout hold, make-up | legit | correct | P2 | open |
| #2424 | Ops-health page and stuck-work gaps | legit need | redesign: one "Needs you" inbox | P2 | new issue |
| #3425 | No incident-response procedure | legit, a document | correct | P2 | open |
| #2482 | Reported messages can be edited or deleted | partly | redesign | P3 | chat safety issue |
| #2725 | Recordings deleted under dispute or hold | legit | one hold column | P2 | recording holds (Stream list) |
| #3372 | Older money and support defects | items 6 to 9 legit and narrow; item 4 partly fixed; 10 to 12 unverified | correct | P3 | open |
| #3272 | Case sizing reads another payer's payment | partly fixed; no money moves on it | correct | P4 | open |
| #2578 | "My expert isn't scheduling" flow | legit | correct | P3 | open |
| #2302 | Referral and trial complaint types | legit gap | wrong dependency: it waits on a registry that should not be built | P3 | handle as generic cases |
| #2740 | Seat-leave dead page; seeded cases | cosmetic or seed-only | correct | P4 | open |
| #3512 | Back-office follow-ups | the support items are legit | correct | P3 | open |
| #2815 | Earnings transfer after a collaborator is removed | legit, blocked on a tax sign-off | correct | P3 | blocked |
| #3485, #3484, #3222 | Class and product page reviews | product reviews are built; a fallback to the expert's overall rating is wrong | partial | P2 | review score model |
| #3059 | Schema drift on a support column | fixed | n/a | — | close |
| #2574 | Booking handoff | stale: a session prompt | n/a | — | close |
| #2573, #1849, #1828, #739 | Role bundles, callbacks, in-app credit, an AI copilot | speculative | defer | P4 | deferred |

## Not verified

Whether an expert-services marketplace is an "e-commerce entity" and an "intermediary" is a question for counsel, as are the retention numbers and the consent text. Items 10 to 12 of #3372 were not checked.
