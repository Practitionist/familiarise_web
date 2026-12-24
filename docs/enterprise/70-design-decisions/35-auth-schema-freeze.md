---
title: The auth schema is frozen at launch; later changes are additive only
band: 70-design-decisions
audience: sde3
status: live
last-reviewed: 2026-10-10
---

# ADR 35 — Auth schema freeze

## Context

The auth tables were about to be written to by real users, and two things
make changing them later expensive. Tightening a column (nullable to NOT
NULL, `timestamp` to `timestamptz`, a string to an enum) rewrites the table
under traffic. BetterAuth 1.7 also checks the generated Prisma client on
the first auth request and fails every `/api/auth/*` call if a table or
column it writes is missing. Before launch the database is disposable, so
this was the cheap moment to make the schema right (#705, PR #1878).

## Decision

Freeze the auth schema at the pre-MVP reset in this shape:

| Model                     | Frozen shape                                                                                                                                                                                              |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `User`                    | `role`, `emailVerified`, `banned`, `twoFactorEnabled` NOT NULL with defaults; `createdAt`/`updatedAt` `timestamptz`. No `lower(email)` index: BetterAuth lowercases emails before every write and lookup. |
| `Session`                 | BetterAuth core + `impersonatedBy`; `@@index([userId, createdAt])` (device list) and `@@index([expiresAt])` (sweep); `timestamptz`.                                                                       |
| `Account`                 | Unchanged columns, unique `(providerId, accountId)`; `timestamptz`.                                                                                                                                       |
| `Verification`            | `@@index([expiresAt])`; identifiers stored hashed (`verification.storeIdentifier: "hashed"`); `timestamptz`.                                                                                              |
| `TwoFactor`               | `userId @unique`; `verified` (default true) and `failedVerificationCount` (default 0) NOT NULL; `lockedUntil` `timestamptz`.                                                                              |
| `SsoProvider`             | Real FK to `Organization` (cascade), `userId` set-null, `domainVerified` (staff approval), `createdAt`/`updatedAt`; `samlConfig` kept nullable for later.                                                 |
| `OrganizationSSOSettings` | `enforceSSO`, `defaultPersonaForAutoJoin`, `version`. No domain list: verified `OrgDomainClaim` rows are the only domain truth.                                                                           |
| `Invitation`              | `role` is `OrgRole`, `status` is `InvitationStatus`.                                                                                                                                                      |

Two guards keep it that way:

- `scripts/ci/check-auth-schema.ts` (CI "Auth schema guard") runs
  BetterAuth's own `getExpectedSchema` + `diffSchema` for the app's real
  options against the Prisma DMMF, plus a field-type check.
- `prisma/sql/check-constraints.sql` ends with a `REVOKE ALL` on `public`
  from Supabase's `anon` and `authenticated` roles, including default
  privileges. The app only connects as the owner through Prisma, and the
  anon key is public, so without it the Data API could read sessions and
  accounts. It is a no-op where those roles do not exist.

After launch, changes are additive only: new nullable or defaulted columns,
new tables and new indexes. Renames, drops, type changes and new NOT NULL
columns without a default need their own ADR and a migration plan.

Additive changes made under this rule so far:

| Model             | Addition                                                                                                                                          | Why                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `Session`         | `reauthenticatedAt DateTime? @db.Timestamptz`                                                                                                     | Step-up: sensitive actions need it, or `createdAt`, within 15 minutes (`lib/auth/step-up.ts`)    |
| `Passkey` (table) | `@better-auth/passkey` columns (`credentialID` unique, `publicKey`, `counter`, `deviceType`, `backedUp`, `transports`, `aaguid`), cascade on user | Operator passkeys (`lib/auth/passkey-policy.ts`)                                                 |
| `SsoProvider`     | `provenAt DateTime? @db.Timestamptz`, `provenByUserId String?`                                                                                    | Enforce-on needs one successful OWNER sign-in through the provider (`lib/sso/provider-proof.ts`) |
| `OnboardingDraft` | `version Int @default(0)`                                                                                                                         | Compare-and-set on draft saves; a stale tab gets a 409, not a silent overwrite                   |

The `Passkey` table and the `Session.reauthenticatedAt` field are also declared
to BetterAuth (the passkey plugin and `session.additionalFields`), so the schema
guard checks them.

## Alternatives considered

- **Additive-only now, tighten later.** Every deferred item becomes a table
  rewrite on live data.
- **Row-level security policies instead of `REVOKE`.** Nothing reads these
  tables through PostgREST, so policies would be machinery with no caller.
- **Diffing against `npx auth generate` output.** That needs the CLI and a
  formatter-stable Prisma file; reusing the runtime's own comparison is the
  same rule with no text diff.

## Consequences

The reset `db push` rewrites the auth tables (type changes, new FKs and
enums) and must run on an empty or disposable database. BetterAuth upgrades
that add columns now fail CI rather than production. The decisions behind
this shape (D1–D28 of the #1878 review) are summarized below.

| Decision              | Outcome                                                                                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1–D2                 | BetterAuth 1.7, pinned exactly (1.7.30 today); keep the two PRs                                                                                                                                   |
| D3–D6, D24            | DB-only sessions, no cap, no device columns, 30-day sliding; operators capped ([ADR 35](34-user-session-visibility-and-revocation.md))                                                            |
| D7, D25               | Mandatory TOTP for staff/admin only; operators use credential sign-in                                                                                                                             |
| D8, D23, D26          | Staff created with `createUser` + reset link; ADMIN suspend/reactivate and resend                                                                                                                 |
| D9                    | Impersonation off; `Session.impersonatedBy` kept                                                                                                                                                  |
| D10–D11, D20–D22, D28 | OIDC-only SSO, staff-approved providers, no org plugin ([why every gate reads OrgMembership](../00-foundations/04-roles-and-permissions.md#why-every-gate-reads-orgmembership)), one domain truth |
| D12–D14, D27          | BetterAuth rate limiter on Upstash, generic errors, Turnstile on mail-sending endpoints only, own HIBP check                                                                                      |
| D15–D16               | Google and GitHub only; CSP report-only at launch                                                                                                                                                 |
| D17–D19               | This freeze, one `REVOKE` sidecar, invitation enums                                                                                                                                               |

## Deprecated & Superseded Approaches

- **A planned `jitEnabled` column.** JIT membership is decided by an approved
  provider covering the user's domain (`lib/sso/jit-membership.ts`); no flag was
  added, so do not add one.
