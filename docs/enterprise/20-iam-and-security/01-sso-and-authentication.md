---
title: Single sign-on for an organisation
type: how-to
audience: engineers and support staff setting up or debugging an organisation's SSO
status: live
last-reviewed: 2026-12-29
---

# Single sign-on for an organisation

How an organisation turns SSO on, enforces it and avoids locking its people out. SSO is OIDC only (Google Workspace, Microsoft Entra ID, Okta and the like); SAML and SCIM are not supported. Plugin options, claim checks, secret encryption and session sweeps are in [the SSO design](../../authentication/sso.md). What happens to a person at sign-in is in [joining and sessions](02-jit-and-session-refresh.md).

## Who may do what

The organisation's side is under **Settings → Domains and sign-in**.

| Action                                                   | Who                                                                            |
| -------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Read domain claims, providers and settings               | `identity.read`: `OWNER`, `MAINTAINER`. No role gets the client secret back    |
| Claim domains, register or change providers, enforce     | `identity.manage`: `OWNER` only, who alone sees the DNS token                  |
| Approve or revoke a provider; turn enforcement on or off | A platform `ADMIN`, after a fresh sign-in and with a reason, in `OpsActionLog` |

## Turn SSO on

Each step needs the one before it. The organisation routes are under `/api/organizations/[orgId]`.

1. **Claim and verify each email domain.** `POST domain-claims` returns a token. Publish it as a TXT record at `_familiarise-verify.<domain>`, then call `POST domain-claims/[domain]/verify`. A domain has one verified owner. Verifying it deletes every other organisation's unverified claim on it, so a pending claim that vanished was beaten, not lost. A suspended organisation cannot claim, verify or release.
2. **Register the OIDC provider.** `POST sso/providers` takes the issuer, discovery URL, client id, client secret and the domains it covers (one Entra tenant with several suffixes is one provider). The organisation must be `ACTIVE`, and every domain must be verified and not covered by another of its providers. The server runs discovery, generates the `providerId` and stores the settings encrypted. The provider starts unapproved, and platform admins are told. PKCE is always on and the scopes are `openid email profile`.
3. **Wait for staff approval.** A platform `ADMIN` approves it from the back-office Organizations page. Approval checks every covered domain's claim again and tells the organisation's owners, as revocation does. Until then no one can sign in through it.
4. **Prove it.** An active `OWNER` signs in once through the provider, which stamps `provenAt`. The settings page reads "Approved — sign in once as an owner" until then.
5. **Enforce (optional).** `PATCH sso` with `enforceSSO: true` needs an `ACTIVE` organisation, a verified domain, an approved provider and a proven one. It ends the sessions of everyone whose email is on an enforced domain, members or not, except the session of the person who turned it on.

The provider row shows the redirect URI, `${BETTER_AUTH_URL}/api/auth/sso/callback/<providerId>`.

**Set the identity provider up so that it vouches for the email,** or the sign-in is refused. In Entra, add the `xms_edov` optional claim to the ID token. Google accounts must be Workspace accounts, so that the token names a covered domain in `hd`. Every issuer other than Entra must say `email_verified: true`, in the ID token or on its userinfo endpoint. [Connect Okta or Microsoft Entra](06-connect-okta-or-entra.md) has the steps for both. The [claim checks](../../authentication/sso.md#2-sign-in-claim-checks-and-jit-membership) list each refusal. While the organisation is suspended or deactivated, its provider signs nobody in, new identity or returning (`SSO_ORGANIZATION_INACTIVE`). Members still reach their own account with a password (or **Forgot password**) or Google.

An identity that passes is marked verified, so it links to an existing verified account with the same email. A person holds one identity per provider (`SSO_ACCOUNT_ALREADY_LINKED`).

## Which sign-ins are enforced

Enforcement is per email domain. Look for the four questions, any of which leaves every sign-in method open.

```mermaid
flowchart TB
  accTitle: Is SSO enforced for this email domain
  accDescr: A domain is enforced only when it has a verified claim, the organisation is active and enforces SSO, an approved provider covers it and a covering provider is proven. Otherwise any sign-in method works.
  A{"Verified claim<br/>on the domain?"}
  B{"Organisation ACTIVE<br/>and enforceSSO on?"}
  C{"Approved provider<br/>covers it?"}
  D{"A covering provider<br/>proven?"}
  OPEN["Any sign-in method"]
  E{"Signing in through a<br/>covering provider?"}
  OK["Session, 24 hours at most"]
  NO["SSO_REQUIRED"]
  A -->|"no"| OPEN
  A -->|"yes"| B
  B -->|"no"| OPEN
  B -->|"yes"| C
  C -->|"no"| OPEN
  C -->|"yes"| D
  D -->|"no"| OPEN
  D -->|"yes"| E
  E -->|"yes"| OK
  E -->|"no"| NO
```

The check runs on every new session (`assertSsoSessionAllowed`), so calling the password route directly does not get past it. Domains are judged one by one, so a second verified domain with no provider, such as one verified only to lift the seat cap, keeps password and Google sign-in. An enforced session ends 24 hours after sign-in however active it is, which bounds how long someone disabled at the identity provider keeps access ([lifetimes](../../authentication/architecture.md#31-lifetimes)).

The organisation's audit log records a refused sign-in (`SSO_SIGN_IN_REFUSED`, for `SSO_REQUIRED` and `SSO_EMAIL_DOMAIN_MISMATCH`), at most once per email, code and hour, so admins can see who was turned away. Claims, provider registration and changes, and enforcement flips are audited too.

## Change or remove a provider

| To do this                 | How                                                    | What happens, and what is refused                                                                                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rotate the client secret   | `PATCH sso/providers/[providerId]` with `clientSecret` | Same `providerId`, redirect URI and approval. The new secret is unproven, so an owner signs in through it once more. Refused (`SSO_ENFORCED_REPROVE`) while SSO is enforced and no other provider is proven                                       |
| Add or drop domains        | The same `PATCH` with `domains`                        | A new domain must be verified and uncovered. Under enforcement, the sessions on an added domain end                                                                                                                                               |
| Change issuer or client id | Delete and register again                              | A new redirect URI and a new approval                                                                                                                                                                                                             |
| Delete a provider          | `DELETE sso/providers/[providerId]`                    | Refused (409) for the last approved, proven provider while enforced. Owners are told                                                                                                                                                              |
| Release a domain           | `DELETE domain-claims/[domain]`                        | Unapproves every provider that covers it and clears its proof, in the same transaction. Refused (409) if that would leave no approved, proven provider while enforced. Claiming again needs new DNS proof, a new approval and a new owner sign-in |
| Revoke approval (staff)    | The admin approval route with `approve: false`         | Clears the proof. Refused (`LAST_APPROVED_SSO_PROVIDER`) while enforced and no other provider is proven                                                                                                                                           |

Entra client secrets expire, after 24 months at most, so plan the rotation before the date.

## Do not get locked out

- Enforce only after step 4. A misconfigured identity provider is then found before anyone is signed out.
- A pending, suspended or deactivated organisation never enforces ([organisation status](../00-foundations/05-organization-lifecycle.md)).
- **If the identity provider breaks,** its users cannot sign in, and an owner on that domain cannot reach the settings page either. Ask a platform `ADMIN` to press **Stop enforcing SSO** on the back-office organisation page (`POST /api/admin/organizations/[orgId]/sso-enforcement`). People then use a password (or **Forgot password**) or Google until it is fixed. Staff can turn it back on once a provider is approved and proven.

## Errors from the setup routes

| Code or status                     | Cause and fix                                                    |
| ---------------------------------- | ---------------------------------------------------------------- |
| `DNS_VERIFICATION_FAILED` 422      | The TXT record is missing or differs. DNS can take a few minutes |
| `DNS_RESOLVE_ERROR` 502            | The lookup itself failed. Try again                              |
| `DOMAIN_ALREADY_CLAIMED` 409       | Another organisation holds the domain                            |
| `DOMAIN_NOT_OWNED` 422             | The organisation has not claimed the domain                      |
| `DOMAIN_NOT_VERIFIED` 422          | The claim is not verified yet                                    |
| `DOMAIN_ALREADY_COVERED` 409       | Another provider of the organisation covers it                   |
| `OIDC_DISCOVERY_FAILED` 422        | Wrong issuer or discovery URL, or the document could not be read |
| `SSO_ENCRYPTION_KEY_MISSING` 500   | `AUTH_CONFIG_ENCRYPTION_KEY` is not set or is malformed          |
| `DOMAIN_VERIFICATION_REQUIRED` 403 | Enforce was asked without a verified domain                      |
| 409 with no code                   | Enforce was asked with no approved provider                      |
| `SSO_NOT_PROVEN` 409               | No owner has signed in through an approved provider              |
| `VERSION_CONFLICT` 409             | Changed in another session. Reload and retry                     |

Errors a member sees at sign-in are in [failure answers](../../authentication/sso.md#6-failure-answers).

## Worked example

IIT Madras (`iit-madras`) is seeded with Charlotte Anderson as `OWNER`. The seed wires no identity provider, so assume a Google Workspace on `students.iitm.example`.

| When (IST, January 2027) | What happens                                                                   | State afterwards                              |
| ------------------------ | ------------------------------------------------------------------------------ | --------------------------------------------- |
| Mon 11, 10:00            | Charlotte claims the domain and publishes the TXT record                       | Claim unverified                              |
| Mon 11, 10:20            | She verifies it, then registers the provider                                   | Claim verified, provider unapproved           |
| Tue 12, 11:00            | An admin approves the provider                                                 | Sign-in through it works, nothing is enforced |
| Tue 12, 11:15            | Charlotte signs in through it                                                  | Provider proven                               |
| Tue 12, 11:20            | She turns enforcement on                                                       | Other sessions on the domain end              |
| Wed 13, 09:00            | A student on the domain tries a password, is told `SSO_REQUIRED`, and uses SSO | The session ends by Thu 14, 09:00             |

## Check it works

`__tests__/db/enterprise/sso-sign-in.db.test.ts` signs people in through the site's own configuration, a stand-in provider and a real Postgres. `tests/e2e/local/sign-in-with-a-work-account.spec.ts` sets a provider up in a browser. For a real provider, follow [the test in the connection guide](06-connect-okta-or-entra.md#test-it).

## Where in code

- `app/api/organizations/[orgId]/sso/route.ts`, `app/api/organizations/[orgId]/sso/providers/`, `app/api/organizations/[orgId]/domain-claims/`
- `app/api/admin/organizations/[orgId]/sso-enforcement/route.ts` and `app/api/admin/organizations/[orgId]/sso-providers/[providerId]/approval/route.ts`
- `lib/sso/enforce-session.ts`, `session-sweeps.ts`, `provider-proof.ts`, `provider-coverage.ts`, `provider-schemas.ts`
- `lib/labels/org-errors.ts` (the settings page's wording for refusals)

## Deprecated & Superseded Approaches

- **Organisation-wide enforcement over every verified domain, with one provider per domain.** It locked out the users of a second domain that had no provider. Per-domain coverage replaced it.
- **"Existing sessions are not affected by enforcement".** Enforce-on ends sessions.
- **Delete and re-create to rotate a secret.** The in-place `PATCH` replaced it.
- **Trusting the identity provider's email claim** without the `email_verified`, `hd` and `xms_edov` checks.
