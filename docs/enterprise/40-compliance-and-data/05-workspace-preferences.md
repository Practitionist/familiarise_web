---
title: Operator workspace preferences
type: reference
band: 40-compliance-and-data
audience: engineers changing the organisation workspace or its settings
status: live
last-reviewed: 2026-12-24
---

# Operator workspace preferences

What follows an operator across their organisations? One person can run several, so a small row, `OrgWorkspaceProfile`, holds their own preferences. Settings that belong to an organisation live on that organisation instead.

## What is stored

| Column                         | Meaning                                                  | Set by                                       |
| ------------------------------ | -------------------------------------------------------- | -------------------------------------------- |
| `defaultLandingOrganizationId` | The organisation `/dashboard` opens first                | Workspace settings, Default landing          |
| `locale`                       | A BCP-47 tag such as `en-IN`. Nothing reads it to format | The API only; the settings page has no field |

The row exists for users whose platform role is `ORG_OPERATOR`. Creating an organisation makes it, and `ensureOrgWorkspaceProfile()` adds it to an onboarded operator who lacks one.

### Where the default landing organisation takes effect

`resolveDashboardLanding()` (`lib/dashboard/landing.ts`) sends an operator to `/dashboard/organization/<id>` only while their session still shows an active membership of an active organisation with that id. Otherwise they land on the workspace home. Hard-deleting the organisation clears the column (`onDelete: SetNull`); deactivating it leaves the value, and the check above skips it.

**Example.** An operator owns Wipro and LearnPro Academy and pins Wipro. `/dashboard` opens Wipro. If Wipro is deactivated on 2 February 2027 at 09:00 IST, the next visit opens the workspace home.

## Reading and writing

`GET` and `PATCH /api/org-workspace/[orgWorkspaceId]/settings`. The id in the URL must be the caller's own profile, otherwise 404, so nobody reads another operator's preferences.

- `GET` returns the profile and `candidateOrgs`, the organisations the caller owns, without deactivated ones.
- `PATCH` takes only these two keys, and an unknown key is a 400. A missing key leaves the column alone and `null` clears it.
- A landing organisation must be one the caller owns with an `ACTIVE` membership, otherwise 400 `DEFAULT_LANDING_ORG_INVALID`.

The settings page has three sections under `/dashboard/org-workspace/[orgWorkspaceId]/settings/`: `landing`, `notifications` (the person's own `NotificationPreference` switches, saved through `PUT /api/novu/preferences`) and `account`.

## Does a new setting belong here?

Ask whether two operators of one organisation could want different values.

| Setting                                          | Lives on                                          |
| ------------------------------------------------ | ------------------------------------------------- |
| Which organisation opens first, personal formats | `OrgWorkspaceProfile`                             |
| Name, branding, tax identity                     | `Organization` and its rows                       |
| Single sign-on                                   | `OrganizationSSOSettings`                         |
| Billing currency and funding                     | `BillingAccount`                                  |
| Which notices reach a person                     | `NotificationPreference`, never a workspace field |

## Where in code

- `app/api/org-workspace/[orgWorkspaceId]/settings/route.ts`, `lib/data/org-workspace.ts`, `lib/dashboard/landing.ts`, `lib/profiles/ensure-org-workspace-profile.ts`.
- `app/dashboard/org-workspace/[orgWorkspaceId]/settings/`, model `OrgWorkspaceProfile` in `prisma/schema.prisma`.

## Deprecated & Superseded Approaches

- A workspace-wide notification routing column was removed. It duplicated the person's own switches.
- A display-currency column was removed. Settlement is rupees only, and `PATCH` refuses both removed keys.
