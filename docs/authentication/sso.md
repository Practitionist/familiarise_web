---
title: Single sign-on design
type: explanation
audience: engineers changing SSO code, and on-call debugging a refused SSO sign-in
status: live
last-reviewed: 2026-12-25
---

# Single sign-on design

This page answers one question: how an organisation's sign-in works, and what refuses it. An organisation routes its people through its own identity provider (IdP) over **OIDC**, such as Google Workspace, Microsoft Entra ID or Okta. SAML and SCIM are not supported. Setting a provider up, who may do what and the errors of the setup routes are in [single sign-on for an organisation](../enterprise/20-iam-and-security/01-sso-and-authentication.md). The sign-in itself runs on BetterAuth's `sso()` plugin, with the options in [`lib/sso/plugin-options.ts`](../../lib/sso/plugin-options.ts).

Five rules carry the design:

1. **A provider signs nobody in until platform staff approve it.** The plugin runs with `domainVerification.enabled`, and the admin approval route is the only writer that sets `domainVerified` to true.
2. **A provider covers only domains the organisation proved by DNS.** This is checked at registration, at a domain change, at approval and on every new account link (`assertProviderDomains`, `assertSsoEmailOnDomain`). The unique index `org_domain_claims_verified_domain_key` gives a verified domain one owner.
3. **The IdP must vouch for the email** on every sign-in, before a session exists.
4. **A domain is enforced only with proof.** An organisation `OWNER` must have signed in through a covering provider.
5. **BetterAuth's own provider endpoints are off.** `disabledPaths` in `lib/auth.ts` covers registration, the list, get, update and delete endpoints, the plugin's domain verification and the shared `/sso/callback`. `/sso/saml2/*` answers 404, and `providersLimit: 0` lets no user own a provider.

## 1. Lifecycle of a provider

Look for the two ways back from "proven": a new client secret removes the proof, and a revoke or a released domain removes the approval too.

```mermaid
stateDiagram-v2
  accTitle: Lifecycle of an SSO provider
  accDescr: A domain is claimed and verified by DNS, a provider is registered, staff approve it, an owner proves it by signing in and enforcement can then be turned on. A new client secret returns it to approved, and a revoke or released domain returns it to registered.
  [*] --> Claimed: owner claims a domain
  Claimed --> DomainVerified: DNS TXT record found
  DomainVerified --> Registered: owner adds the provider
  Registered --> Approved: platform admin approves
  Approved --> Proven: an owner signs in through it
  Proven --> Enforced: enforceSSO on
  Enforced --> Proven: enforceSSO off
  Proven --> Approved: client secret changed
  Approved --> Registered: revoked or domain released
  Proven --> Registered: revoked or domain released
  Registered --> [*]: deleted
  Proven --> [*]: deleted
```

"Enforced" is a setting of the organisation (`OrganizationSSOSettings.enforceSSO`), not a column of the provider. The organisation's writes need the `identity.manage` key, which only an `OWNER` holds.

| Change            | Approval and proof                        | Refused when                                                                                                                                                                 |
| ----------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Register          | Starts unapproved                         | Organisation not `ACTIVE`, domain unverified or already covered, or discovery fails                                                                                          |
| Approve (`ADMIN`) | Sets `domainVerified`                     | A covered domain has no verified claim (`DOMAIN_NOT_VERIFIED`)                                                                                                               |
| New client secret | Keeps approval, **clears the proof**      | `SSO_ENFORCED_REPROVE` (409): SSO enforced, this provider approved and proven, and no other one is. 409 `SSO_PROVIDER_MISCONFIGURED` when the stored settings cannot be read |
| New domain list   | Keeps both                                | As at registration                                                                                                                                                           |
| Revoke (`ADMIN`)  | Clears both                               | `LAST_APPROVED_SSO_PROVIDER`: SSO enforced and no other provider approved and proven                                                                                         |
| Release a domain  | Clears both on every provider covering it | 409: SSO enforced and no approved, proven provider would remain                                                                                                              |
| Delete            | Row removed                               | 409: provider approved, SSO enforced and no other approved, proven one                                                                                                       |

A change of issuer or client id is a delete and a new registration. Provider edits are audited (`SSO_PROVIDER_UPDATED`) and written by compare-and-set on `updatedAt`, so a concurrent edit answers 409 `VERSION_CONFLICT`. After a secret change an owner signs in through the provider again to prove it. Approval, revocation and the staff enforcement route need a fresh sign-in and a reason, and write an `OpsActionLog` row. Providers awaiting approval are on the **Needs action** tab of the back-office Organizations page, and the organisation's own back-office page can also revoke.

The IdP gets one redirect URI for each provider, built on the server from `BETTER_AUTH_URL` (`lib/sso/derive-urls.ts`): `/api/auth/sso/callback/<providerId>`. Check that path against the installed `@better-auth/sso` at every version bump. PKCE is always on and the scopes are `openid email profile`. The discovery URL and every discovered endpoint must pass the public-address guard (`assertPublicUrl`), so a sign-in never dials a private host.

`SsoProvider.domain` holds a sorted, comma-separated list, the shape the plugin parses, so one Entra tenant with several suffixes is one provider. The routes keep the lists of an organisation's providers disjoint (`lib/sso/provider-coverage.ts`). `providerId` is generated (`oidc-` and 16 hex characters), and the constraint `sso_provider_id_not_reserved` refuses the ids of the social buttons and `credential`.

## 2. Sign-in, claim checks and JIT membership

The sign-in page asks `GET /api/auth/sso/domain-check?email=` when the email field loses focus. It answers `ssoBody` whenever an approved provider covers the domain. `enforceSSO` says whether the password form is hidden; when it is false the page offers the company's button under the password form. Either way the button is named after the organisation. Before the email is known, the same sign-in can be started from **Work or staff sign-in** on the sign-in page.

```mermaid
sequenceDiagram
  accTitle: SSO sign-in from the domain check to the first session
  accDescr: The page finds the provider by email domain, the identity provider returns to the callback, account hooks check the domain and the claims before any session, then the session gate runs and the organisation membership and proof are written.
  participant B as Browser
  participant A as BetterAuth
  participant I as Customer IdP
  participant D as Postgres
  B->>A: domain-check (email)
  A-->>B: provider, organisation name, enforceSSO
  B->>A: POST /sign-in/sso (providerId)
  A-->>B: redirect with state and PKCE
  B->>I: authenticate
  I-->>A: callback with a code
  A->>I: token exchange, verify the ID token
  A->>D: user and account hooks
  alt a hook refuses
    A-->>B: error URL with the code, no session
  else all pass
    A->>D: session gate, new Session
    A->>D: provisionUser joins the organisation
    A->>D: stamp proof if an owner
    A-->>B: cookie, organisation home
  end
```

### What the hooks check

The checks run in this order. `user.create.before` runs checks 2 and 3 for a new user, and a returning sign-in (`account.update.before`) runs checks 5 to 7.

| #   | `account.create.before` checks                                                       | Refusal                       |
| --- | ------------------------------------------------------------------------------------ | ----------------------------- |
| 1   | The account is not `STAFF` or `ADMIN`: operators have no SSO                         | `STAFF_PASSWORD_SIGN_IN_ONLY` |
| 2   | The organisation is not suspended or deactivated                                     | `SSO_ORGANIZATION_INACTIVE`   |
| 3   | The email's domain is covered by the approved provider and is still a verified claim | `SSO_EMAIL_DOMAIN_MISMATCH`   |
| 4   | The user has no other identity at this provider                                      | `SSO_ACCOUNT_ALREADY_LINKED`  |
| 5   | The organisation's status again                                                      | `SSO_ORGANIZATION_INACTIVE`   |
| 6   | An ID token is present and readable                                                  | `SSO_ID_TOKEN_MISSING`        |
| 7   | The IdP vouches for the email (table below)                                          | One of the two codes below    |

A user created on `/sso/*` is marked `emailVerified`, so a later sign-in links to it. The trust basis is the approved provider and the covered domain.

| Issuer                                                 | Requirement                                                          | Refusal                      |
| ------------------------------------------------------ | -------------------------------------------------------------------- | ---------------------------- |
| `login.microsoftonline.com`, `sts.windows.net` (Entra) | `xms_edov` is true. Only when it is absent, `email_verified` is true | `SSO_EMAIL_NOT_VERIFIED`     |
| `accounts.google.com`                                  | `email_verified` is true, and `hd` is one of the provider's domains  | `SSO_HOSTED_DOMAIN_MISMATCH` |
| Every other issuer                                     | `email_verified` is true, in the ID token or on `/userinfo`          | `SSO_EMAIL_NOT_VERIFIED`     |

`hd` and `xms_edov` are read from the verified ID token only. Okta states `email_verified` on `/userinfo` only. The plugin fetches that with the same sign-in's access token and refuses it unless its `sub` is the ID token's; `identityPolicy` keeps the value for the account hook (`lib/sso/userinfo-claim.ts`). When both places state it, both must say true.

A refusal stores no new link and leaves an old one unchanged, so a refused identity cannot block the real one. If the same callback had just created the user, that empty row is deleted (`discardUnfinishedSsoUser`).

### Joining on first sign-in

`provisionUser` runs on every SSO sign-in, after the session is made and before the cookie is set (`lib/sso/jit-membership.ts`). JIT means "just in time": the membership is created when the person arrives.

```mermaid
flowchart TB
  accTitle: Just-in-time organisation membership
  accDescr: An existing membership is left alone. Otherwise an inactive organisation or a full unverified one skips the join, a pending invitation supplies the role, and the join is skipped if the organisation cannot hold that persona.
  E{"Membership<br/>row exists?"}
  E -->|"yes"| KEEP["Left as it is"]
  E -->|"no"| S{"Organisation usable<br/>and a seat free?"}
  S -->|"no"| SKIP["Signed in,<br/>not joined"]
  S -->|"yes"| I{"Pending invitation<br/>for this email?"}
  I -->|"yes"| R["Its role and persona,<br/>invitation accepted"]
  I -->|"no"| M["MEMBER with the<br/>default persona"]
  R --> C{"Organisation can hold<br/>the persona?"}
  M --> C
  C -->|"no"| SKIP
  C -->|"yes"| J["Membership, profile,<br/>audit row, webhook"]
```

| Case                                 | Result                                                                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Existing row, `ACTIVE`               | Kept. The proof step below still runs                                                                                           |
| Existing row, `SUSPENDED`, `REMOVED` | Never reactivated, so the IdP cannot undo an admin's removal                                                                    |
| Erased account                       | Refused. The callback fails before the cookie is set                                                                            |
| Organisation `PENDING_VERIFICATION`  | At most 5 active members (`UNVERIFIED_ORG_SEAT_CAP`). A sign-in after a seat frees joins                                        |
| Persona needs a capability           | `EXPERT` needs `canHost`, `LEARNER` needs `canSponsor`, and a `MEMBER` needs a persona. Otherwise skipped; the invitation stays |
| Two sign-ins at once                 | One wins the unique membership row. The other reads as already a member                                                         |

The transaction is Serializable, and an invitation is marked accepted in that same transaction. A skipped join still signs the person in. The default persona (`defaultPersonaForAutoJoin`) can only be set to `LEARNER`, so only a pending `EXPERT` invitation produces an expert here, and it creates a placeholder expert profile.

**Proof.** When the person is an `ACTIVE` `OWNER` of the provider's organisation, `provenAt` and `provenByUserId` are stamped by a compare-and-set on `provenAt IS NULL` (`lib/sso/provider-proof.ts`).

A new SSO user has no DPDP consent record, because `user.create.after` writes none on `/sso/*`. The onboarding gate collects it. The BetterAuth organization plugin is not installed.

**Example.** Wipro's provider covers `wipro.com` and is approved. On Monday 11 January 2027 at 10:00 IST an employee with no account types their `wipro.com` address, sees the Wipro button and signs in at Wipro's IdP. The ID token carries `email_verified: true`. A user and an account are created, a session is made, and they join Wipro as a `MEMBER` with the `LEARNER` persona. Their first stop is the onboarding gate. Had neither the token nor `/userinfo` said `email_verified`, they would land on sign-in with `SSO_EMAIL_NOT_VERIFIED` and no user row would remain.

## 3. Enforcement and deprovisioning

`session.create.before` calls `assertSsoSessionAllowed` (`lib/sso/enforce-session.ts`) on every new session: password, social, SSO, verification and password change. A domain is **enforced** when all of these hold: it has a verified claim; its organisation is `ACTIVE` with `enforceSSO` on; an approved provider covers it; and at least one covering provider is proven. An enforced domain gets a session only from the callback of a covering provider, and every other path answers `SSO_REQUIRED`, whatever accounts the user has linked. Every other domain stays open, including a second verified domain that no provider covers. The [decision chart](../enterprise/20-iam-and-security/01-sso-and-authentication.md#which-sign-ins-are-enforced) draws the same questions.

A refusal writes `SSO_SIGN_IN_REFUSED` to `OrgAuditLog`, as `SSO_EMAIL_DOMAIN_MISMATCH` does, at most once per email, code and hour (`lib/sso/refusal-audit.ts`).

Turning enforcement on needs an approved, proven provider, checked inside the writing transaction.

| Who turns it on or off | Route                                                   | Notes                                                                                                  |
| ---------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Organisation `OWNER`   | `PATCH /api/organizations/[orgId]/sso`                  | Turning it on also needs a verified domain. A `version` column stops two admins overwriting each other |
| Platform `ADMIN`       | `POST /api/admin/organizations/[orgId]/sso-enforcement` | The recovery path when the IdP breaks: owners on that domain cannot reach the settings page either     |

**Session sweeps** (`lib/sso/session-sweeps.ts`) run in the caller's transaction.

| Trigger                                                         | Sessions ended                                              |
| --------------------------------------------------------------- | ----------------------------------------------------------- |
| Enforcement turned on                                           | Everyone with an email on an enforced domain, member or not |
| Domain verified, or added to a provider, while enforced         | Everyone on that domain                                     |
| Member removed or suspended, with an email on a verified domain | That person's sessions                                      |

On the organisation's own routes, the first two keep the caller's own session. Leaving an organisation yourself does not end your sessions, and removing an outside identity, such as an expert on a personal address, does not sign them out of their own use. A session made by the callback for an enforced domain ends 24 hours after sign-in however active it is ([lifetimes](./architecture.md#31-lifetimes)), so a person disabled at the IdP loses access within a day. Unenforced SSO sessions slide like any other. With no SCIM, removing or suspending the membership and this cap are how access is taken away.

### Why approval, proof and per-domain enforcement

- **Staff approval.** A self-service switch would let an owner route a domain's users to any IdP they control. That is why the plugin's own verify-domain endpoint is off.
- **Proof before enforcement.** A misconfigured provider would otherwise lock every user out, the owner included.
- **Per domain.** Enforcing every verified domain locked out the users of a domain that had no provider.

## 4. Client secret encryption

The whole `oidcConfig` JSON, secret included, is stored as an AES-256-GCM envelope (`lib/sso/secret-crypto.ts`): `sso:v1:<kid>:<iv>:<tag>:<ciphertext>`.

- The key is `AUTH_CONFIG_ENCRYPTION_KEY`, 64 hex characters (`openssl rand -hex 32`), separate from every other key. Registering or changing a secret without it fails with `SSO_ENCRYPTION_KEY_MISSING`.
- `kid` is the first 8 hex characters of the key's SHA-256, so a row written under a missing key reads as `key_unavailable`, not as tampering.
- Every reader, the plugin included, gets plain text through a Prisma result extension (`lib/prisma-sso-secret-extension.ts`). There is no plain-text fallback, and the settings list does not select the column.
- No route returns the secret to any role. An owner changes it with the key icon on the provider row. SAML is not built and the `samlConfig` column stays unused: look again at the plugin's own SAML when a signed deal needs it.

To change the encryption key, follow [SSO secret key rotation](../enterprise/50-operations/02-runbooks.md#sso-secret-key-rotation) (`scripts/rotate-sso-secret-key.ts`).

## 5. Notifications and rate limits

Every platform `ADMIN` is told when a provider is registered, and the organisation's `ACTIVE` owners when it is approved, revoked or deleted (`lib/email/senders/sso.ts`, through the guarded send path, so the pre-launch guard applies).

The sign-in limits are generous because enforcement signs out a whole office behind one address: `/sign-in/sso` 300 per 15 minutes, `/sso/callback/*` 1000 per 15 minutes and the domain check 1000 per hour, each per IP ([rate limiting](./rate-limiting-and-abuse.md)).

## 6. Failure answers

| Symptom                                 | Code                           | Cause and fix                                                                                 |
| --------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------- |
| "Use your organisation's sign-in"       | `SSO_REQUIRED`                 | Working as designed. The organisation audit log has a row                                     |
| Personal Google account refused         | `SSO_HOSTED_DOMAIN_MISMATCH`   | Use the Workspace account                                                                     |
| Entra user refused                      | `SSO_EMAIL_NOT_VERIFIED`       | Add the `xms_edov` optional claim to the ID token in the app registration                     |
| ID token for another client or issuer   | `invalid_provider`             | The client ID or issuer is wrong. `error_description` is `token_not_verified`                 |
| Existing account, address not confirmed | `account not linked`           | **Forgot password** confirms it. Also the answer when the provider does not cover the domain  |
| No ID token                             | `SSO_ID_TOKEN_MISSING`         | Check the app registration's scopes and response type                                         |
| Email outside the covered domains       | `SSO_EMAIL_DOMAIN_MISMATCH`    | The IdP asserted another domain, or the organisation lost the claim                           |
| Second identity from one IdP            | `SSO_ACCOUNT_ALREADY_LINKED`   | One identity per provider per user. [Remove the old one](./sso-identity-removal.md)           |
| Organisation suspended or deactivated   | `SSO_ORGANIZATION_INACTIVE`    | Members still use a password (or **Forgot password**) or Google                               |
| Turning enforcement on answers 409      | `SSO_NOT_PROVEN`               | An owner signs in once through the approved provider                                          |
| Provider settings cannot be read        | `SSO_PROVIDER_MISCONFIGURED`   | If the key is missing, restore it. Otherwise delete the provider and register it again        |
| Registration fails at discovery         | `OIDC_DISCOVERY_FAILED`        | Wrong issuer or discovery URL. The response names the reason                                  |
| Nobody can sign in through the provider | none                           | It is not approved yet: see the back-office **Needs action** tab                              |
| The IdP is down                         | An `?error=` code, or its page | No fallback under enforcement. A platform `ADMIN` turns enforcement off until the IdP is back |

The sentence a customer reads for each code is in [errors](./errors.md). The vendor steps behind each are in [connect Okta or Microsoft Entra](../enterprise/20-iam-and-security/06-connect-okta-or-entra.md). Tests are in `__tests__/sso/`; `__tests__/db/enterprise/sso-sign-in.db.test.ts` runs the whole sign-in through `lib/auth.ts` on real Postgres.

## Where in code

- `lib/sso/plugin-options.ts`, `jit-membership.ts`, `account-claims.ts`, `account-domain.ts`, `idp-claims.ts`, `userinfo-claim.ts`, `enforce-session.ts`, `session-sweeps.ts`, `provider-proof.ts`, `provider-coverage.ts`, `provider-schemas.ts`, `oidc-discovery.ts`, `derive-urls.ts`, `secret-crypto.ts`, `refusal-audit.ts`, `unlink-identity.ts`, `redact-oidc-config.ts`, `domains.ts`.
- `app/api/organizations/[orgId]/sso/route.ts`, `app/api/organizations/[orgId]/sso/providers/`, `app/api/organizations/[orgId]/domain-claims/`, `app/api/auth/sso/domain-check/route.ts`.
- `app/api/admin/organizations/[orgId]/sso-enforcement/route.ts` and `app/api/admin/organizations/[orgId]/sso-providers/[providerId]/approval/route.ts`.

## Deprecated & Superseded Approaches

- **Organisation-wide enforcement, with one provider per domain** matched exactly. Replaced by per-domain coverage and a comma-separated list.
- **Delete and re-create to change a secret.** It changed `providerId` and needed a new approval. Replaced by `PATCH`.
- **Ignoring the IdP's `email_verified`** and creating SSO users unverified. Replaced by the claim checks.
- **SAML, SCIM, a break-glass account and the BetterAuth organization plugin** were removed. Delete any code you find for them.
