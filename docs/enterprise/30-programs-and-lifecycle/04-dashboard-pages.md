---
title: Dashboard pages
band: 30-programs-and-lifecycle
audience: sde1
status: live
last-reviewed: 2026-12-26
---

# Dashboard pages

Every organization-scoped dashboard page lives under
`app/dashboard/organization/[orgId]/**`. Roles are granted through the
permission matrix in `lib/auth/org-permissions.ts`; the sidebar
(`lib/dashboard/nav/organization.ts`), the page guards and the API routes all
read the same keys. The sidebar is cosmetic. The API route is the enforcer,
and the page guard keeps the URL honest.

Two page-guard styles coexist. A server guard protects the page's own server
reads, and the API routes protect API requests; neither relies on the other.
Pages that read through server data helpers (for example `my-program`, which
calls `getMyProgramData` and `getOrgMemberCatalog` after its guard) are
enforced by the page guard alone. The client-guarded pages below are safe
because the API behind each checks the same key:

- **Server guard** (`requireOrgAccess` in the page): `members`, `billing`,
  `analytics`, `catalog`, `collaborations`, `library`, `messages`, `requests`,
  `appointments`, `compensation`, `my-program`, `support/*`, `settings`.
- **Client guard** (`useRequireOrgAccess` redirecting to `/home`): `programs`,
  `contracts`, `payouts`, `audit`, `consent`. The page shell renders for a beat
  before the redirect, but the data routes refuse the role regardless.

## Page tree

The active route set under `app/dashboard/organization/[orgId]/` (see
[ADR 19](../70-design-decisions/19-personal-vs-org-dashboard-split.md)). The
sidebar holds the viewer's own pages, then People, Paying for members, Hosting
experts, Records and Help & support; Settings opens from the header avatar menu.

```
/dashboard/organization                        -> server-redirect: OrgWorkspace -> /dashboard/org-workspace/<id>/home,
                                                  everyone else -> /dashboard
/dashboard/organization/create                 -> org-creation wizard
/dashboard/organization/[orgId]                -> role-aware redirect:
                                                  SUSPENDED -> /appointments;
                                                  LEARNER -> /my-program (canSponsor) else /appointments;
                                                  EXPERT -> /compensation (canHost) else /appointments;
                                                  OWNER, MAINTAINER, BILLING_ADMIN, MANAGER, SUPPORT -> /home;
                                                  no membership -> the personal dashboard
/home                    Overview, shaped by role (see "`/home`" below).
/my-program              LEARNER's places: what is used and left, what they cover, the sessions
                         counted on each, money owed, members-only plans, Leave. A host-only
                         org shows an empty state.
/compensation            My pay: the viewer's earnings, share and sessions under the org (anyone
                         with an expert profile), and Leave. A sponsor-only org shows an empty state.
/appointments            Tabs Mine | Everyone | No time yet (?tab=unscheduled);
                         /appointments/[id] is the detail page, with /documents and
                         /recordings beneath it.
/requests                Booking requests for members who deliver (an expert profile on a host org).
/messages                Stream chat for this org's conversations only.
/collaborations          Co-hosting: a delivering member's own plans. A viewer holding
                         catalog.manage is forwarded to /catalog/cohosts.
/library                 Session documents | Session recordings, each Mine | Everyone.
/members                 Tabs People (roster, or the names-only directory) | Invitations.
                         ?member=<id> opens one person; /members/import imports learners.
/programs                The list (in use and paused, ended). /programs/new creates one;
                         /programs/[id] is one program, with /change and /add beneath it.
/contracts               The list. /contracts/new creates one; /contracts/[id] is one
                         contract, with /renew beneath it.
/billing                 Tabs Invoices & usage | Wallet & licence | Purchase orders |
                         Payment disputes | Member spend.
/catalog                 Org-owned webinar and class plans; /catalog/[type]/new creates one: a
                         webinar with its time, a class whose times are set next, on
                         /catalog/class/[classId]/timings. No page here opens a saved draft
                         again, so none is offered.
                         Tab Products (while ENABLE_HOST_ORGS is on): the org's digital
                         products; /catalog/products/new and /catalog/products/[id].
/catalog/cohosts         Offerings › Co-hosts: every hosted plan and its collaborators.
/payouts                 Tabs Runs & earnings | Payout account | Rate cards & routing.
/analytics               Reports: rollups, session-quality aggregate, Utilization CSV.
/audit                   Activity log: per-org OrgAuditLog with category filters.
/audit/consent           Activity log › Data permissions: the ConsentArtifact roster;
                         records withdrawal requests. /consent forwards here.
/support                 Help & support: Support cases | Evidence requests | Member support
                         activity (/support/activity); detail at /support/requests/[caseKey]
                         and /support/evidence/[requestId].
/settings/[section]      general | branding | sso | billing | webhooks | data-exports.
```

### Surfaces that are tabs, not routes

Several former sidebar entries were a filter or a single table, so they became
tabs on the page that owns the object. The standalone `purchase-orders`,
`reimbursements` and `disputes` routes are deleted and answer 404; their
content is now Billing tabs.

| Page            | Tabs / sections                                                                                                                                                                                           | Notes                                                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `/members`      | `members` (roster), `invitations`                                                                                                                                                                         | Learning and teaching are a filter on the roster, not tabs. Invitations needs `invitations.manage`.                                 |
| `/billing`      | `invoices` (Invoices & usage), `wallet` (WALLET or LICENSE funding), `purchase-orders` (`purchaseOrders.read`), `disputes` (`disputes.read`), `member-spend` (PERSONAL funding and `reimbursements.read`) | The Purchase orders tab opens by permission, not by `requiresPO`: `requiresPO` only makes a PO mandatory on contracts and invoices. |
| `/payouts`      | `runs` (Runs & earnings), `payout-account`, `rate-cards` (Rate cards & routing)                                                                                                                           | A BILLING_ADMIN repoints an expert's payout recipient from the routing section.                                                     |
| `/support`      | Support cases, Evidence requests, Member support activity                                                                                                                                                 | Layout-level links, not `?tab=`. Activity needs `operations.read`.                                                                  |
| `/settings`     | one URL per section                                                                                                                                                                                       | Rendered by `SettingsLayout`; each section carries its own gate (see the matrix).                                                   |
| `/library`      | Session documents, Session recordings; each with Mine and Everyone                                                                                                                                        | See "Library: Mine and Everyone".                                                                                                   |
| `/appointments` | Mine, Everyone, No time yet                                                                                                                                                                               | See "Appointments scopes".                                                                                                          |

### Appointments scopes

| Scope            | Query              | Data source                | Who sees it                                                               |
| ---------------- | ------------------ | -------------------------- | ------------------------------------------------------------------------- |
| `mine` (default) | `?scope=mine`      | `getOrgMemberAppointments` | any ACTIVE or SUSPENDED member, so a pure LEARNER sees their own sessions |
| `everyone`       | `?scope=everyone`  | `getOrgAppointments`       | ACTIVE with `operations.read`                                             |
| `unscheduled`    | `?tab=unscheduled` | org pending-requests read  | ACTIVE with `appointments.unscheduled.read` (OWNER, MAINTAINER, MANAGER)  |

A viewer without the grant never sees the toggle, and a hand-edited URL falls
back to Mine rather than erroring. The Mine scope mounts a video-only
`StreamProvider` so Join works without opening a chat socket. The Everyone
scope of a sponsoring organization also lists the webinar and class seats its
own members hold on its money in sessions hosted elsewhere: each row shows the
member, the session title, the date and attendance, and nothing about other
attendees or the host.

A row opens `/appointments/[id]`, which resolves three views in order: the
attendee's full detail, the deliverer's detail, then the operator view of
metadata only (`operations.read`). The funding org's payer-side actors can also
cancel or ask to reschedule a 1:1 booking from it. Every refusal is
`notFound()`, so the page never confirms that an appointment exists.

### Payout routing, approval and compensation

Three pages and tabs here each read a matrix key. Org › Payouts carries an "Experts' payout routing" section, where
a holder of `payouts.read` sees each EXPERT member's name and current payout
recipient, and a holder of `members.payoutRecipient.change` (OWNER or BILLING_ADMIN)
changes it through a confirm dialog backed by
`/api/organizations/[orgId]/expert-payout-routing`; this is where a
BILLING_ADMIN, who cannot open the member list, decides where experts are
paid. Org › Payouts › Runs labels a PENDING batch "Awaiting approval", offers
an "Awaiting approval (n)" filter, and shows Approve to holders of
`payouts.approve`, because an org batch is paid only after approval. An
EXPERT's `/compensation` page shows only the split that applies to that
expert, resolved as their membership override, else the org default, else the
platform default, and the offering editor's Materials tab shows the expert a
"Changed by <Org>" line for every file the organization changed on an
org-owned plan.

There is no `/credits` route; the wallet view is a tab inside `/billing`. There
is no org `/plans` page either: discovery reads each per-type plan's visibility
(see [public pages & discovery](05-public-pages-and-discovery.md)).

A few additional surfaces are not in the org-scoped tree:

- `/organizations/invite/[token]` — invite-accept landing
  (`app/organizations/invite/[token]/page.tsx`).
- `/dashboard/org-workspace/[orgWorkspaceId]/**` — **the cross-org portfolio**,
  titled "All organizations" in the UI. Keyed on `OrgWorkspaceProfile.id`. Has
  its own sidebar (mirrors `/dashboard/admin` and `/dashboard/staff`) with four
  pages. Its labels were deliberately renamed away from `Billing` and
  `Settings`: both collided head-on with the per-org dashboard's entries of the
  same name, and an operator moving between the two layers had no way to tell
  which one they were looking at.
  - `/home` — "Overview". Cross-org stats row + grid of orgs you OWN (showing live `walletBalancePaise`, low-wallet warning, dunning suspension, or pending verification badges) + "+ New organization" CTA. Organisations that are not active sit in the same collapsed "Not active" group as on Spend.
  - `/activity` — cross-org audit feed aggregating `OrgAuditLog` rows
    across all owned orgs with `<FilterBar>` organization and category filters (including `WEBHOOK`). Cursor-paginated. Distinct from per-org
    `/audit` which scopes to one org and supports rich filters.
  - `/billing` — labelled **"Spend"**. Cross-org outstanding invoices +
    wallet balance roll-up using `StatRow`/`Stat`. Distinct from per-org `/billing`, which mutates
    one org's wallet and invoices. Read-only. The headline totals and the
    Overview stats count ACTIVE organisations only; a deactivated, suspended
    or unverified organisation is listed with its status in a collapsed
    "Not active" group below the table and adds nothing to the totals.
  - `/settings` — renders through `SettingsLayout` (`WORKSPACE_SETTINGS_SECTIONS` in `lib/dashboard/nav/workspace.ts`):
    - `/settings/account` — personal Account details, Sign-in & security, Privacy & data, and Consent (`<AccountSettings />`), reached from the avatar menu's "Account settings" entry.
    - `/settings/landing`, `/settings/notifications`, `/settings/account` — the default landing org (persisted via `PATCH /api/org-workspace/[orgWorkspaceId]/settings`), the operator's personal notification panel (`PUT /api/novu/preferences`) and account security, reached from the avatar menu's "All organizations settings" entry.
  - The bare `/dashboard/org-workspace/[orgWorkspaceId]` URL redirects to
    `/home`.
  - `/create` — same `<CreateOrganizationWizard />` as
    `/dashboard/organization/create`, but inside this dashboard's
    chrome (operators creating their 2nd, 3rd, … org never leave the
    chrome). Both entry points redirect to
    `/dashboard/organization/<newOrgId>/home` on success.
- `/dashboard/admin/**` — the platform admin surface that can verify,
  suspend, or deactivate any org. Lives outside this doc set.

The bare `/dashboard/organization` URL is a server-redirect:
OrgWorkspace → `/dashboard/org-workspace/<id>/home`; everyone else → `/dashboard`.
Members move between orgs through the `ContextSwitcher`, anchored at the top of
every dashboard sidebar and repeated in the mobile Menu sheet.

## Role-visibility nav-map

The same `[orgId]` URL lands different people on different surfaces.
`[orgId]/page.tsx` does the role-branched redirect; from there the sidebar shows
only what that role's gate lets through. Capability gates apply on top: a
`canHost=false` org hides Offerings, Co-hosting and Payouts even from an
OWNER, and a `canSponsor=false` org hides Programs, Contracts,
Billing and My program.

```mermaid
flowchart TD
  ENTRY["/dashboard/organization/[orgId]<br/>role-branched redirect"]
  ENTRY -->|LEARNER| LRN["/my-program"]
  ENTRY -->|EXPERT| EXP["/compensation"]
  ENTRY -->|OWNER, MAINTAINER, BILLING_ADMIN, MANAGER, SUPPORT| HOME["/home"]
  ENTRY -->|SUSPENDED| SUS["/appointments, Mine only"]

  HOME --> OPS["Operations roles (OWNER, MAINTAINER, MANAGER, SUPPORT):<br/>Reports, Activity log, Everyone tabs"]
  HOME --> FIN["Finance roles (OWNER, MAINTAINER, BILLING_ADMIN, MANAGER):<br/>Billing and its tabs, Programs"]
  HOME --> GOV["Governance (OWNER, MAINTAINER):<br/>Settings, Invitations, program design"]
```

Access is not a cumulative rank floor. Every surface is a key in the matrix
that lists exactly the roles it admits, so the "Roles" column below names the
keys and the roles each one holds.

## Route × Role matrix

Derived from `lib/auth/org-permissions.ts` (the keys), `lib/dashboard/nav/organization.ts`
(the sidebar) and each page's guard. `✓` means the role holds the page's
gate. `p` means the role passes only with an expert profile on the
membership (an OWNER can deliver too). `—` means the gate refuses the role: a
server-guarded page answers a neutral "You don't have access to this page", a
client-guarded one redirects to `/home`. Every member can reach `/home`,
`/appointments` (Mine), `/messages`, `/library` (Mine) and `/support`; a
SUSPENDED member keeps only Overview, Appointments (Mine) and Library (Mine).
"(nav only)" in the Needs column means the capability gates the sidebar item,
while the page itself renders an empty state when the capability is absent.

| Route                                  | Needs                   | Gate (matrix key)                                                       | OWNER | MAINT. | BILLING | MANAGER | SUPPORT | EXPERT | LEARNER |
| -------------------------------------- | ----------------------- | ----------------------------------------------------------------------- | :---: | :----: | :-----: | :-----: | :-----: | :----: | :-----: |
| `/home`                                | —                       | any active member                                                       |   ✓   |   ✓    |    ✓    |    ✓    |    ✓    |   ✓    |    ✓    |
| `/my-program`                          | `canSponsor` (nav only) | `myProgram.read`                                                        |   —   |   —    |    —    |    —    |    —    |   —    |    ✓    |
| `/compensation`                        | `canHost` (nav only)    | expert profile or EXPERT (`deliversForOrg`)                             |   p   |   p    |    p    |    p    |    p    |   ✓    |    p    |
| `/appointments` Mine                   | —                       | active or suspended member                                              |   ✓   |   ✓    |    ✓    |    ✓    |    ✓    |   ✓    |    ✓    |
| `/appointments` Everyone               | —                       | `operations.read`                                                       |   ✓   |   ✓    |    —    |    ✓    |    ✓    |   —    |    —    |
| `/appointments` Unscheduled            | —                       | `appointments.unscheduled.read`                                         |   ✓   |   ✓    |    —    |    ✓    |    —    |   —    |    —    |
| `/appointments/[id]`                   | —                       | on the booking, or `operations.read`                                    |   ✓   |   ✓    |    —    |    ✓    |    ✓    | on it  |  on it  |
| `/requests`                            | `canHost`               | expert profile (others are redirected)                                  |   p   |   p    |    p    |    p    |    p    |   p    |    p    |
| `/messages`                            | —                       | active member                                                           |   ✓   |   ✓    |    ✓    |    ✓    |    ✓    |   ✓    |    ✓    |
| `/library` Mine                        | —                       | active or suspended member                                              |   ✓   |   ✓    |    ✓    |    ✓    |    ✓    |   ✓    |    ✓    |
| `/library` Everyone                    | —                       | `operations.read`, ACTIVE                                               |   ✓   |   ✓    |    —    |    ✓    |    ✓    |   —    |    —    |
| `/members` directory                   | —                       | `members.directory`                                                     |   ✓   |   ✓    |    ✓    |    ✓    |    ✓    |   ✓    |    ✓    |
| `/members` roster                      | —                       | `members.read`                                                          |   ✓   |   ✓    |    —    |    ✓    |    ✓    |   —    |    —    |
| `/members` Invitations                 | —                       | `invitations.manage`                                                    |   ✓   |   ✓    |    —    |    —    |    —    |   —    |    —    |
| `/programs`                            | `canSponsor`            | `programs.read`; manage `programs.manage`                               |   ✓   |   ✓    |  read   |  read   |    —    |   —    |    —    |
| `/contracts`                           | `canSponsor`            | `contracts.read`; manage `contracts.manage`                             |   ✓   |  read  |  read   |    —    |    —    |   —    |    —    |
| `/billing`                             | `canSponsor`            | `billing.read`; manage `billing.manage`                                 |   ✓   |  read  |    ✓    |  read   |    —    |   —    |    —    |
| `/catalog`, `/catalog/[type]/new`      | `canHost`               | `catalog.manage`                                                        |   ✓   |   ✓    |    —    |    ✓    |    —    |   —    |    —    |
| `/catalog/class/[classId]/timings`     | `canHost`               | `catalog.manage` or `appointments.actForOrg.reschedule`                 |   ✓   |   ✓    |    —    |    ✓    |    —    |   —    |    —    |
| `/catalog/products/*`                  | `canHost`               | `catalog.manage`                                                        |   ✓   |   ✓    |    —    |    ✓    |    —    |   —    |    —    |
| `/collaborations`                      | `canHost`               | `deliversForOrg`, own plans; `catalog.manage` is forwarded to Co-hosts  |   →   |   →    |    —    |    →    |    —    |  own   | own (p) |
| `/catalog/cohosts`                     | `canHost`               | `catalog.manage`, every hosted plan                                     |   ✓   |   ✓    |    —    |    ✓    |    —    |   —    |    —    |
| `/payouts`                             | `canHost`               | `payouts.read`; manage and approve `payouts.manage` / `payouts.approve` |   ✓   |  read  |    ✓    |    —    |    —    |   —    |    —    |
| `/analytics`                           | —                       | `operations.read`; money tiles `billing.read`                           |   ✓   |   ✓    |    —    |    ✓    |    ✓    |   —    |    —    |
| `/audit`                               | —                       | `audit.read`; CSV `dataExports.people`                                  |   ✓   |   ✓    |    ✓    |    ✓    |    ✓    |   —    |    —    |
| `/audit/consent`                       | —                       | `consent.read`, `consent.requestWithdrawal`                             |   ✓   |   ✓    |    —    |    ✓    |    —    |   —    |    —    |
| `/support` Support cases               | —                       | `supportRequests.org` (others get an empty state)                       |   ✓   |   ✓    |    ✓    |    ✓    |    ✓    |   —    |    —    |
| `/support` Evidence requests           | —                       | any active member                                                       |   ✓   |   ✓    |    ✓    |    ✓    |    ✓    |   ✓    |    ✓    |
| `/support/activity`                    | —                       | `operations.read`                                                       |   ✓   |   ✓    |    —    |    ✓    |    ✓    |   —    |    —    |
| `/settings/general`, `/branding`       | —                       | `settings.manage`                                                       |   ✓   |   ✓    |    —    |    —    |    —    |   —    |    —    |
| `/settings/sso`                        | —                       | `identity.read`; writes `identity.manage`                               |   ✓   |  read  |    —    |    —    |    —    |   —    |    —    |
| `/settings/billing` (Billing contacts) | —                       | `billing.manage`                                                        |   ✓   |   —    |    ✓    |    —    |    —    |   —    |    —    |
| `/settings/webhooks`                   | —                       | `integrations.manage`                                                   |   ✓   |   —    |    ✓    |    —    |    —    |   —    |    —    |
| `/settings/data-exports`               | —                       | `dataExports.people` or `dataExports.finance`                           |   ✓   |   ✓    |    ✓    |    —    |    —    |   —    |    —    |

Points the table compresses:

- **Billing tabs.** Invoices & usage opens with `billing.read`. Purchase orders
  opens with `purchaseOrders.read` and Payment disputes with `disputes.read`,
  both the same four finance readers. Member spend also needs PERSONAL funding.
  Mutations are `billing.manage` and `purchaseOrders.manage` (OWNER,
  BILLING_ADMIN). A reader without `billing.manage` (MAINTAINER, MANAGER) sees
  one line naming the role that can pay or request an invoice
  (`rolesHoldingLabel` in `lib/labels/org-labels.ts`, read from the permission
  matrix) and pointing at Ask us. Draft invoices are listed, exported and
  opened only by a role with `billing.manage`; for anyone else the server
  leaves them out and answers 404 by id (`visibleInvoiceWhere` in
  `lib/enterprise/invoice-visibility.ts`), and a usage row billed on a draft
  reads "On an invoice not yet issued". A void or cancelled invoice shows no
  due date, nor does a draft (`shownDueDate`). The Purchase orders tab tells the same readers
  which role can add, edit or cancel a PO, and its Linked column counts in
  words ("1 contract · 3 invoices"), drafts counted only for a role with
  `billing.manage`, as in the billing account's invoice count.
- **Billing figures.** "Pending charges · N bookings not yet invoiced" counts
  SUCCEEDED payments with no `billableToOrgInvoiceId`. A Usage charges row
  reads the same field: a booking charge names the invoice its payment was
  billed on ("WIPRO-2026-0004 · Void"), and says "Not yet invoiced" only under
  that predicate (`lib/data/org-receivables.ts`). "Outstanding" counts issued
  and overdue invoices, whether or not they are past due; "Unpaid balance" is the `ORG_RECEIVABLE` ledger
  balance, every charge not yet paid whether invoiced or not.
- **Payouts.** Three tabs. A BILLING_ADMIN cannot read the member list, so the
  Expert routing section on the Rate cards & routing tab is where it decides
  where experts are paid.
- **My pay and Requests are not role pages.** They follow the member's
  own expert profile, which is why the sidebar offers My pay only to
  the EXPERT role while the page also admits an OWNER who delivers.
  My pay and My program render an empty state, not a 404, when the org
  lacks the capability.
- **Consent.** OWNER, MAINTAINER and MANAGER read the roster. Granting and
  withdrawing are the member's own acts; the operator's button only records a
  withdrawal request the member then sees in Account settings.
- **Audit.** The categories a role may filter by follow `audit.read.ops` and
  `audit.read.money`; the CSV export needs `dataExports.people`. A draft
  invoice's generation row (`INVOICE_GENERATED`, status `DRAFT`) reaches the
  Activity log, its CSV and the Overview's recent changes only for a role with `billing.manage`
  (`auditRowScope` in `lib/enterprise/audit-visibility.ts`).
- **Support cases.** OWNER, MAINTAINER, BILLING_ADMIN, MANAGER and SUPPORT read
  and raise org-owned cases; the other roles see a pointer to their own
  appointment instead.

### Capability kinds

An org's capability decides which structural gate a route needs, on top of the
role. `deriveCapabilityKind` in `lib/labels/org-labels.ts` names the four
shapes:

| Kind      | `canSponsor` | `canHost` | Routes it unlocks                                                            |
| --------- | :----------: | :-------: | ---------------------------------------------------------------------------- |
| `SPONSOR` |      ✓       |     —     | My program, Programs, Contracts, Billing                                     |
| `HOST`    |      —       |     ✓     | My pay, Requests, Offerings, Co-hosting, Payouts                             |
| `HYBRID`  |      ✓       |     ✓     | both sets                                                                    |
| `INERT`   |      —       |     —     | none; creation refuses it, so an existing INERT org is a configuration error |

### Library: Mine and Everyone

The Library (`lib/library/library-query.ts`, `lib/data/document-library.ts`,
`lib/data/recording-library.ts`) is one component with two scopes per artifact.

| Rule                                     | Mine                                                                           | Everyone                                                                                                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who                                      | any ACTIVE or SUSPENDED member                                                 | ACTIVE with `operations.read`; the route re-checks `libraryScopeFor`                                                                                                        |
| Which bookings                           | the viewer's own bookings (as buyer, attendee or deliverer) tagged to this org | `orgOwnedAppointmentWhere(orgId)`: tagged to the org and unpaid or paid from an org rail (WALLET, INVOICE, LICENSE), or delivered on a plan the org hosts whoever bought it |
| A personally paid, org-tagged booking    | listed (it is the viewer's own)                                                | not listed: the tag alone is not ownership                                                                                                                                  |
| An org-hosted plan bought by a B2C buyer | listed only if the viewer is a party                                           | listed, because the org hosts it                                                                                                                                            |
| What a row carries                       | files, plan materials, recordings                                              | counts only: document threads open and done, recordings count and minutes; never a file name, URL or title of a file                                                        |
| Filters                                  | search `q`, person, source, status, kind, dates                                | kind, dates and status only; `q`, person and source are ignored server-side so a match cannot confirm a file name or a participant                                          |
| Row link                                 | the session's documents or recordings page                                     | the operator-metadata session detail at `/appointments/[id]`                                                                                                                |

Documents list consultations, mentorships and trials; webinar and class
bookings appear only in recordings.

### Open policy question

`members.directory` is held by every role, so any member, a LEARNER included,
can list every active member's name, avatar and role. Whether a LEARNER should
see the other learners (and which fields) is undecided; the matrix pins the
current grant, and narrowing it means a new key rather than a rank change.

## `/home`: the Overview

What needs the viewer comes first, and each variant reads only what its role may.

| Viewer                     | What it shows                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- |
| OWNER, MAINTAINER, MANAGER | Needs you, programs, recent changes and figures. A new organisation sees "Get started" or a note instead.     |
| BILLING_ADMIN              | Late invoices and payouts to approve, the latest invoices, money rows of the Activity log and money figures.  |
| SUPPORT                    | Needs you, members asking for help (subject and status only) and the queue by status.                         |
| Learner, expert            | The next session, Needs you, what is left on each program or the pay, and what is coming (`org-overview.ts`). |
| Suspended member           | Only that booked sessions still happen.                                                                       |

Both lists are **pure** derivations in `lib/enterprise/org-activation.ts`:

- **`deriveActionCenter`** ("Needs you") lists only pages the viewer can open,
  offers only actions the role holds (otherwise the row says who can) and offers
  no payment until the organisation is active. The wallet row uses the same
  floor test as the `wallet-low-balance` job.
- **`deriveActivationChecklist`** ("Get started"): a sponsor runs about, verify,
  address (`buyerAddressProblem`), contract, program, invite, assign; a
  host-only organisation about, verify, invite.

The shell's banner owns pending verification and suspension. While
`ENABLE_LIVE_PAYOUTS=false`, `PROCESSING` payouts read as held, never failed
([feature flags](06-feature-flags-and-rollout.md)).

## People pages

| Page                   | What it offers                                                                                                                                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Members                | Search by name or email, role, learns or teaches, department, status and order, all in the address. A role without `members.read` sees names and roles only. A viewer with no My program, My pay or Settings leaves the organisation from here |
| One person             | Role, department, status and, for finance, where an expert is paid (`members.manage`, `members.payoutRecipient.change`). Places on programs are sent only to `programs.read`                                                                   |
| Invitations            | Copy the link, send again, send all unsent, cancel (`invitations.manage`)                                                                                                                                                                      |
| Import                 | Learners only, from a file or a pasted list (`invitations.manage`, sponsoring organisations)                                                                                                                                                   |
| Remove                 | What is still open is listed first, each with a link; sessions an expert still has to give stop everyone                                                                                                                                       |
| Appointments, Everyone | Type, status, search and suspended members are server filters over every page. Search matches titles, experts, the person who asked and this organisation's paid seats, never another sponsor's or the public's                                |
| One booking            | When and with whom. The program's name is sent only to `programs.read`; `operations.read` sees how many files and recordings exist, never what is in them                                                                                      |

## Programs and contracts pages

One screen is one address. A list row opens the record, and every decision is its own page or one dialog. Buttons follow the permission matrix, and none that writes is offered while the organisation is not `ACTIVE`, because the routes refuse it.

| Page            | What it offers                                                                                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One program     | Use, rules, people and what changed. Add people and take off (`programs.assign`); change, rename, pause, end (`programs.manage`); a person's dates (`programs.seat.period`) |
| New and change  | One form with "How it will read" or "What changes" beside it. Overlapping coverage is created only through "Create it anyway", which sends `forceOverlap`                   |
| Add people      | Server search and pages over members who learn, up to 100 per request                                                                                                       |
| One contract    | Terms, renew by itself, its programs, its invoices (`billing.read`) and the contracts before it. Changes are `contracts.manage` only                                        |
| A draft         | Editable terms, start, delete                                                                                                                                               |
| Renew or change | A supersede that starts today, with what happens to each side, and a purchase order that may differ from the old one                                                        |

"Delete" replaces "End" while nobody was ever on a program, and a contract that cannot be ended or started lists what blocks it and offers only Close. A refusal is shown in plain words by its `code` (`lib/dashboard/org-commerce/request.ts`).

**What changed** on a program reads `GET .../audit?programId=`, which includes the row where this program replaced another, within the rows the viewer's role may read.

### The config lock

Both record reads return a derived `locked` flag, and the server stays authoritative (`PROGRAM_CONFIG_LOCKED`, `CONTRACT_TERMS_LOCKED`).

- A **locked program** (someone was added, see [programs](02-programs.md)) keeps only its name. "Change what it gives" then supersedes it, moving people over unless the box is cleared; an unlocked one is edited in place. The kind (sessions or money) never changes.
- A **locked contract** is read-only apart from renewing by itself; anything else is a [supersede](07-contract-lifecycle.md).

## DPDP data-export & consent surfaces

Two compliance surfaces sit under the org dashboard:

- **`/settings/data-exports`** — DPDP §11 right-to-access. OWNER and
  MAINTAINER request, list and download the people bundle through
  `dataExports.people`, and OWNER and BILLING_ADMIN do the same for the
  finance bundle through `dataExports.finance`; each requests a bundle (rate-limited 1/24h via `orgDataExportLimiter`);
  a worker picks up the `OrgDataExportJob` within ~10 min, uploads to Supabase
  Storage, and the page exposes a 7-day signed-URL download. The page polls every
  15s while `PENDING`/`PROCESSING` and stops on terminal states
  (`READY`/`FAILED`/`EXPIRED`). (Model is `OrgDataExportJob` — not `OrgDataExport`.)
- **`/consent`** — DPDP consent-artifact roster, read-only. Lists active and
  withdrawn `ConsentArtifact`s. Granting and withdrawing are the member's own
  acts (DPDP §6(4)): an operator records a withdrawal request, which the member
  sees in Account settings next to their own Withdraw control, and nothing is
  withdrawn until they act. Gated by `consent.read` and
  `consent.requestWithdrawal` (OWNER, MAINTAINER, MANAGER) through
  `useRequireOrgAccess`.

## Navigation source of truth

The sidebar is built by `buildOrganizationNav` in
`lib/dashboard/nav/organization.ts` (mounted by `OrgDashboardShell` in
`app/dashboard/organization/[orgId]/OrgDashboardShell.tsx`) from the org's
`canSponsor` / `canHost` flags, the member's expert profile and their
`OrgRole` checked against the permission matrix, which reads the same
`lib/auth/org-permissions.ts` keys as the API routes. The same file owns
`ORGANIZATION_PAGE_LABELS`, so the sidebar label, the page header and the
breadcrumb for a route share one name: Overview, Booking requests,
Collaborations, Sponsorship programs, Audit, Consent, Help & support, and
"Billing contacts" for the `settings/billing` section. The sidebar is
cosmetic — it does not enforce authorization. Every page and API route
calls `requireOrgAccess` / `useRequireOrgAccess` independently. Items
that would 404/403/501 are hidden to keep the nav tidy.

## Personal dashboard routing & ContextSwitcher

Users switch between their personal dashboards (Expert / Learner),
every organization they belong to, their `OrgWorkspace` portfolio, and
backoffice consoles through `ContextSwitcher`
(`components/dashboard/ContextSwitcher.tsx`) at the top of the shared
`DashboardShell` sidebar. When a route needs a fallback redirect target
for a user without an active/suspended membership (such as
`/dashboard/organization/[orgId]/page.tsx` or the invitations dialog),
it resolves the destination through `resolvePersonalDashboardHref` in
`lib/labels/personal-dashboard.ts` (`orgWorkspaceProfile →
expertProfile → learnerProfile`). Do not inline a ternary.

## Invitations dialog polish

Any `ORG_NOT_VERIFIED` error returned from the invitation POST is run through `humanizeOrgError` (`lib/labels/org-errors.ts`)
before it reaches the toast, so users see the friendly sentence
instead of the raw error code.

## Wizard

`/dashboard/organization/create` uses the self-service narrowers from
`lib/labels/org-labels.ts`:

- `SelfServiceFundingSourceSchema` limits the dropdown to `PERSONAL |
WALLET | LICENSE`; INVOICE credit is set by a platform admin.
- `SelfServiceMemberRoleSchema` limits the invite role selector to
  `OWNER | MAINTAINER | BILLING_ADMIN | MANAGER | LEARNER`.

The steps are Org Info, then Billing (sponsors) and Revenue Rates (hosts), then
Invite Team and Review. Logo and banner are uploaded afterwards under
Settings › Branding.

The wizard POSTs `{ canSponsor, canHost, fundingSource, ... }` to
`/api/organizations`. An INERT-result body (both booleans false) is
blocked at the Zod layer before reaching the server.

## Session refetch on membership change

Any API call that flips a membership role (e.g.
`PATCH /members/[memberId]`) returns a fresh `OrgMembership` shape. The
dashboard shell listens for the response and re-fetches the session
via BetterAuth's session client so `organizationMemberships[]` is
updated without a full reload.

## Related docs

- `overview` — the session shape each page consumes.
- `organization-types` — capability behaviour that drives
  visibility.
- `roles-and-permissions` — role gates at the API layer.
- `api-reference` — the route each page calls.
- [`feature-flags-and-rollout`](06-feature-flags-and-rollout.md) — the capability/flag gates that drive page visibility.
- [`contract-lifecycle`](07-contract-lifecycle.md) — the contract term lock the contract page reflects.

## Deprecated & Superseded Approaches

Delete any of these if you meet them in the code; they were replaced on purpose.

- **Two collaborator pages.** `/collaborators` over the same panel as
  `/collaborations` is gone; managers read Offerings › Co-hosts.
- **"Sponsorship programs" as the page name.** The nav label, header and
  breadcrumb read "Programs".
- **`requiresPO` as the Purchase orders tab gate.** The tab follows
  `purchaseOrders.read`; the flag only makes a PO mandatory.
- **Raw `organizationId` as Library ownership.** The Everyone scope used the
  tag, which a member's personally paid booking also carries, and honoured
  `q` and `person`. It now uses `orgOwnedAppointmentWhere` and ignores both.
- **Standalone `purchase-orders`, `reimbursements`, `disputes` routes** and the
  `/credits` alias: all folded into Billing tabs.
- **A branding step in the wizard.** It collected two colours nothing rendered;
  the wizard no longer asks, and the PATCH route still accepts the fields.
- **Bulk `auto-enroll` API and its rate limiter.** No page ever called it;
  assignment goes through the single assignments route.
- **Verification and suspension in the action center.** The shell banner owns
  both; the action center lists only actionable conditions.
