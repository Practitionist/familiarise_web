# Expert dashboard information architecture: the sidebar groups and the Settings hub

**Scope:** `app/dashboard/expert/[expertId]/ExpertDashboardLayout.tsx`, `lib/dashboard/nav/expert.ts`, the `(features)/settings` hub, and the shared `DashboardShell`.

This page records how the expert (Expert) dashboard is organised, and why. The owner locked "Expert" and "Learner" as the platform's end-user terms during this PR's review rounds; "Expert" and "Client" no longer appear in the product surface, though the underlying routes, database enums and `expert`/`learner` code identifiers are unchanged.

## The shell and the sidebar

The expert dashboard now shares one `DashboardShell` with every other dashboard tree (personal, organization, workspace and back office), rather than carrying its own chrome. The shell's sidebar begins with the `ContextSwitcher`, which lets a signed-in person move between their Expert dashboard, their Learner dashboard (if they have also bought a session), every organization they belong to, and — for admins and staff — the back office. Below the switcher, the sidebar is a static, unfiltered list of groups, because every surface on a personal dashboard belongs to the one person who owns it. `buildExpertNav()` in `lib/dashboard/nav/expert.ts` builds it as:

| Group           | Entries                                                                 |
| --------------- | ----------------------------------------------------------------------- |
| (none)          | Home                                                                    |
| Inbox           | Booking requests (count badge), Messages (unread badge), Collaborations |
| Calendar        | Appointments, Availability                                              |
| Sell            | 1:1 & mentorships, Group programs                                       |
| Studio          | Recordings, Session documents, Products                                 |
| Money           | Earnings & payouts, Invite & earn                                       |
| Reputation      | Reviews                                                                 |
| (none)          | My library                                                              |
| Settings & help | Help & support, Settings                                                |

Money holds Invite & earn (`referrals`) next to Earnings & payouts, because referral credit is money the expert earns or spends. Reputation holds Reviews alone.

Sell holds the two plan pages the expert prices and schedules: `sell/sessions` (Consultations, Mentorships) and `sell/programs` (Webinars, Classes), each with a "+ New" type picker (see [Dashboard information architecture](information-architecture.md#sell)). Studio holds what the expert made: hosted Recordings, Session documents and `products` (Digital products, a single list with one "New digital product" action). Collaborations sits in Inbox because it is a queue of invitations to answer first and a list of co-hosted plans second; its page has a plain header with no "+ New" menu. Offering cards copy the expert's signed personal share link (`?via=<token>` / `?ref=<code>`, locking the 10% own-link platform fee), display mentorship cadence and topic/module counts, and hydrate full plan metadata (`deliverables`, `prerequisite`, `material`, `sessionDurationInHours`) in the edit drawer alongside a net take-home preview. Earnings surfaces active `ExpertFeeWaiver` banners, `Own link (10%)` and `Fee waived` badges on ledger rows, a Tax & TDS (`Form 16A`) quarterly summary with a CSV export (this financial year, last financial year or all years, owner only), an Activity list that reaches every personal earning, and Own-Link vs Marketplace revenue split + repeat learner rate on the Analytics tab. Reviews is a dedicated destination where an expert sees their score and, under it, a line per own live webinar or class plan (its score, or "Not enough ratings yet (N of 5 reviewers)", linking to the plan page's reviews), filters by track (`1:1` vs `Group`) or star rating, replies to learners, reports abusive reviews, and shares sanitised review cards or session milestones to LinkedIn/X. Two rules shape this list: a sidebar entry must be a distinct destination, and a daily work surface is not a preference, which is why Availability stays in Calendar rather than moving into Settings.

Settings & help contains **Help & support** and **Settings** in the sidebar. Help & support has separate pages for Support requests, Evidence requests, Reports & appeals, and Product feedback. Request details retain the dashboard shell and a context panel; the shared secondary menu is hidden on detail routes. Product feedback is separate from support conversations, session ratings, and public Reviews. Settings also remains in the avatar menu as a shortcut. The header Help menu links to the same destinations and the public Help Center. The pinned header action is "View public page".

The mobile tab strip carries four tabs plus **Menu**: Home, Requests, Appointments, Messages. Menu opens a sheet with the switcher, the full nav, Settings and Sign out — Availability, Earnings and everything else not in the four tabs is reached from there, replacing the old five-tab strip that left Messages, the planner and Availability unreachable on a phone.

## Home: the setup checklist and the Needs-you rows

Home (`HomeTab.tsx`) renders two things above the stats. The first is the "Get started" checklist (`SetupChecklist`, the same component the organization Home uses). It shows while any of five steps is open and disappears when all five are done; there is no dismiss control and nothing is stored, so a step that regresses reappears by itself. `deriveExpertChecklist()` in `lib/dashboard/expert-checklist.ts` decides each step:

| Step                        | Done when                                                                                                       | Links to                |
| --------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Get your profile verified   | `verificationStatus` is `VERIFIED`                                                                              | `settings/verification` |
| Complete your profile       | Every profile field scores: description, headline, experience, domain detail, work history and an image         | `settings/profile`      |
| Set your weekly hours       | Weekly rows, or custom dates that have not ended, exist for the schedule type the expert runs                   | `availability`          |
| Publish your first offering | A discoverable 1:1, mentorship, webinar or class plan, or a `PUBLISHED` digital product; a draft does not count | `sell/sessions`         |
| Finish payout setup         | `payoutRequirements()` is not blocked and asks for nothing except a GSTIN, which is only ever due later         | `settings/get-paid`     |

`getExpertDashboard()` computes the steps from the inputs of its own profile read (`firstRunProfileSelect(now)` in `lib/data/expert-first-run.ts`), so a fully set-up expert pays no extra query, and `readFirstRunSteps()` returns `null` once every step is done. The profile step reuses the weights in `lib/profiles/profile-completion.ts` minus the availability, plan and verification weights, which are their own steps; see [the onboarding reference](../onboarding/01-system-reference.md).

The second is the Needs-you panel (`ActionRequiredPanel`), whose rows come from `deriveExpertActionItems()` in `lib/dashboard/action-items.ts`. Two rows are new and both are severity `info`: `collab-invites`, the count of pending invitations on live (unarchived) webinar and class plans, links to `collaborations` and uses the same `LIVE_WEBINAR_COLLABORATOR`/`LIVE_CLASS_COLLABORATOR` predicates (`lib/collaborators/live-plan.ts`) that page lists with; `reviews-reply`, the count of live reviews with no reply from the expert, links to `reviews?tab=needs-reply`. The review count uses `NEEDS_REPLY_WHERE` in `lib/reviews-needs-reply.ts`, the same predicate the Reviews inbox filters with.

## Documents and Recordings pages

My library (`library`) is the expert's buyer Library: the shared `LibraryPage` with the Purchases tab (`readDigitalProductLibrary()` keyed by the user), plus Session recordings and Session documents from their learner profile when they have one (see [Dashboard information architecture](information-architecture.md#library)); the old `purchases` URL is gone and answers 404. The Studio group's Recordings and Session documents entries are cross-session indexes, grouped by appointment (`LibraryBrowser`, ten sessions per page), with filters for the learner, kind (All, Consultation, Mentorship, Trial and the group kinds), date and search, and for documents "Started by anyone / you / the learner" (plus "Plan materials only") and the status filters "Your turn", a waiting status, "Done" and "Shared" (one rule, `libraryBucket` in `lib/documents/thread-copy.ts`, places a thread under a filter and `libraryChip` gives its row the same words for the viewer's side: "Waiting for review" for a learner, "Waiting for learner" for an expert, both words in mixed or organisation views). Mentorship headers read "Started <date> · <n> sessions" and class headers "Your batch <start> – <end> · <n> sessions" ("Batch …" for a host), with cards ordered by latest session and every date in the booking pages' display zone. Documents list one expandable row per document thread (title, "Latest: <name>", a "vN · N versions" chip, Started by, status, Updated and Open latest), sorted needs-you first; expanding it lists the versions newest first, and plan materials sit in their own table. Recordings render one session timeline per booking: a header with the plan, expert, "Open booking" and one retention line, then one row per session (Session, Recording with a state badge, Length, Play) that expands into its parts. The per-row Manage is a link to the booking's Recordings page and appears only on a session that still has a part. When different people removed parts of one session, the line names each of them, for example "Removed by LearnPro Academy and Angela Anderson", without a date. Rows link out; the work happens on two dedicated per-appointment pages reached from the appointment details page, which acts as a hub with snapshot cards for Documents, Materials and Recordings; the Materials card ("Files included with this offering.") lists every file with Open and Download and has no page of its own.

| Page                  | Route                                                                  | Purpose                                                     |
| --------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------- |
| Documents workspace   | `/dashboard/expert/[expertId]/appointments/[appointmentId]/documents`  | Review queue, reply, share a file, status banner per thread |
| Recording details     | `/dashboard/expert/[expertId]/appointments/[appointmentId]/recordings` | Sessions, parts, player, manage sheet                       |
| File viewer (new tab) | `/files/documents/[documentId]`, `/files/materials/[materialId]`       | Same-origin viewer that signs on every load                 |

Collaborators and co-hosts see only appointments they are a party to. See [session documents](../documents/README.md#pages-and-routes-per-role) and [who may watch a recording](../stream/30-recordings/03-who-may-watch.md).

## The Availability page

`/dashboard/expert/[expertId]/availability` renders `AvailabilitySection`, which wraps the hours editor the onboarding wizard also mounts (`components/schedule/AvailabilityEditor.tsx`, state in `hooks/scheduling/use-availability-editor.ts`), and the save contract is the strict whole-profile `PUT /api/user/experts/[id]`. The loading, digest and save logic lives once, in `settings/use-consultant-settings-form.ts`, shared with the Profile and Booking mode settings sections. The page's subtitle says the hours are in the schedule's time zone; the selected schedule type's zone line names it. Its loader error ("Couldn't load your profile") is shared with those sections, so it names the profile rather than "settings".

## The Settings hub

Settings still renders through the shared `SettingsLayout` primitive (a grouped hub leading to individual full-width forms with a Settings back link, one URL per section), now shared with the learner, org and back-office trees rather than being expert-specific. `SETTINGS_SECTIONS` in `settings/settings.ts` reads:

| Group          | Section                | URL                       |
| -------------- | ---------------------- | ------------------------- |
| Account        | Account                | `/settings/account`       |
| Account        | Notifications          | `/settings/notifications` |
| Public profile | Profile                | `/settings/profile`       |
| Public profile | Experience & education | `/settings/experience`    |
| Public profile | Verification           | `/settings/verification`  |
| Business       | Booking mode           | `/settings/booking`       |
| Business       | Get paid               | `/settings/get-paid`      |

Account absorbed `/profile`, `/settings/change-password` and the old Security tab, so an expert's name, photo, phone, password, active sessions, connected accounts and account deletion live in one place shared with the learner, workspace, and back-office dashboards. The old Security tab is folded into `account`, and `/profile` no longer exists; `accountSettingsHref` gives each viewer their own Account page (an expert or learner their Account section, ADMIN/STAFF the back-office Settings page, ORG_OPERATOR `/settings/account`). Experience & education lets an expert edit work history and education after onboarding.

Booking mode is how people book the expert (instantly or by request) and whether new 1:1 bookings are open. It is named for the setting, so "Booking requests" means only the Inbox page that lists the requests (its h1 and crumb read "Booking requests"). The hub root `/settings` shows the grouped section list. The payout section is `/settings/get-paid` (`GetPaidClient.tsx` lives directly inside `settings/get-paid/`); `?tab=` is not read. A unit pin (`__tests__/dashboards/settings-hub.test.tsx`) asserts that every section has a unique URL.

The expert hub passes `wide`: full-width panels, a status on Verification, Booking mode and Get paid, and a "Needs you" panel that lists only what the expert has to do. The statuses come from `GET /api/expert/settings-status` (`lib/data/expert-settings-status.ts`), which answers for the signed-in expert only and sends words and tones, never account, PAN or document values; an operator, or a failed read, gets the plain list.

Saving works one way. A switch saves by itself, says "Saved", and flips back if refused. A form with fields has one `SettingsSaveBar`, shown while it differs from what is saved, and `guardLeave` asks before the tab closes or an in-app link leaves it (Back and Forward cannot be held). Payout and tax forms keep their own confirm buttons.

The learner (Learner) Settings hub also uses `SettingsLayout`: its sections are Account, Notifications and Learning profile (`LEARNER_SETTINGS_SECTIONS` in the learner tree's own `settings.ts`), following the same one-URL-per-section pattern.

## Where things are

| Concern                                   | File                                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Home checklist and Needs-you rows         | `lib/dashboard/expert-checklist.ts`, `lib/data/expert-first-run.ts`, `lib/dashboard/action-items.ts`          |
| Sidebar groups, mobile tabs, crumb labels | `lib/dashboard/nav/expert.ts`, `app/dashboard/expert/[expertId]/ExpertDashboardLayout.tsx`                    |
| Shared shell, switcher, header menus      | `components/dashboard/DashboardShell.tsx`, `components/dashboard/ContextSwitcher.tsx`                         |
| Availability page                         | `app/dashboard/expert/[expertId]/(features)/availability/page.tsx`                                            |
| Sell pages, share attribution & editor    | `components/offerings/list/SellPageShell.tsx`, `lib/dashboard/sell-pages.ts`, `components/offerings/**`       |
| Studio Products and Collaborations        | `app/dashboard/expert/[expertId]/(features)/{products,collaborations}/page.tsx`                               |
| Earnings, fee waivers, TDS & analytics    | `app/dashboard/expert/[expertId]/(features)/earnings/{EarningsBuckets,EarningsExportMenu,AnalyticsPanel}.tsx` |
| Reviews inbox, filters & share modal      | `app/dashboard/expert/[expertId]/(features)/reviews/ReviewsInbox.tsx`                                         |
| Settings section registry                 | `app/dashboard/expert/[expertId]/(features)/settings/settings.ts`                                             |
| Get paid client & section page            | `app/dashboard/expert/[expertId]/(features)/settings/get-paid/{page,GetPaidClient}.tsx`                       |
| Hub nav                                   | `components/dashboard/SettingsLayout.tsx`, `app/dashboard/expert/[expertId]/(features)/settings/layout.tsx`   |
| Shared form state and the combined PUT    | `app/dashboard/expert/[expertId]/(features)/settings/use-expert-settings-form.ts`                             |
| Pins                                      | `__tests__/dashboards/settings-hub.test.tsx`, `__tests__/dashboard/nav-targets-resolve.test.ts`               |

## Deprecated & Superseded Approaches

- **Flat root-only library rows.** The Documents index listed one row per thread root and hid its versions. Superseded by expandable thread rows with version history (`components/dashboard/library/DocumentTables.tsx`).
- **One Offerings item.** Offerings (`offerings`) held every plan kind, digital products and Collaborations behind a sub-tab bar and a type pill, inside a Business group. Superseded by the Sell pages and the Studio group; the old URLs answer 404.
- **Products and Collaborations under Sell.** Sell once held four items: the two plan pages, Products (Digital products and a Replays tab) and Collaborations. Products moved to Studio at `products`, because a file the expert made is Studio's subject, and Collaborations moved to Inbox. The Replays tab, `ReplaysPanel`, `HostedReplays`, `listHostedReplays()` and the Recordings page's "Sell as replay" button were deleted; replay sales are closed, and the public `/explore/products?tab=replays` grid is unchanged. `sell/products` and `sell/products?tab=replays` answer 404 with no redirect.
- **"Today" and "Booking requests" settings.** The home entry was called Today although the page is not limited to today (its route is still `home`), and the Settings section for how people book was called "Booking requests", the same words as the Inbox page. They are now Home and Booking mode.
- **"Reputation & growth" and a one-item Money group.** Reviews and Invite & earn once shared a group called Reputation & growth, with Money holding only Earnings & payouts. Invite & earn moved under Money and the group is now called Reputation, with Reviews alone. Do not restore the old group name.
- **Redirect claims.** Earlier versions of this page said the old `purchases` URL, the `settings?tab=availability` deep link and the Offerings URLs redirect. No redirect exists for any of them (see [the decision](../decisions/2026-11-03-dashboard-ia-drop-legacy-redirects.md)); they answer 404.
