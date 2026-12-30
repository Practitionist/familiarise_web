---
title: Connect Okta or Microsoft Entra
type: how-to
band: 20-iam-and-security
audience: engineers and support staff helping an organisation's IT team, and whoever tests a real provider
status: live
last-reviewed: 2026-12-29
---

# Connect Okta or Microsoft Entra

How to connect an organisation's Okta or Microsoft Entra ID to Familiarise by OpenID Connect (OIDC), try it with a free test tenant, and read each refusal. What the rules are and who may do what is in [single sign-on for an organisation](01-sso-and-authentication.md).

The vendor steps were read from Okta's and Microsoft's own documentation on 29 December 2026. They have not been run against a live tenant yet, so correct this page after the first real test.

## The order

The callback address contains an id that exists only after the provider is registered with us. So the app is created at the vendor first, without the right address, and gets it afterwards.

```mermaid
sequenceDiagram
  accTitle: Connecting an identity provider
  accDescr: The owner proves the domain and creates the app at the vendor, registers it with Familiarise, copies the setup address back to the vendor, an admin approves it, and the owner signs in once to prove it.
  participant O as Owner
  participant F as Familiarise
  participant V as Okta or Entra
  participant A as Our admin
  O->>F: Add the domain, publish the TXT record, check it
  O->>V: Create the app, note client ID and secret
  O->>F: Add a sign-in service
  F-->>O: Copy setup address
  O->>V: Set it as the redirect URI
  A->>F: Approve the provider
  O->>F: Sign in with it once
```

## Our values

| Setting               | Value                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------ |
| Protocol              | OIDC, authorization code flow with PKCE (`S256`). No SAML                                                    |
| App type              | A web application with a client secret                                                                       |
| Redirect URI, live    | `https://familiarisenow.com/api/auth/sso/callback/<providerId>`                                              |
| Redirect URI, dev     | `https://dev.familiarisenow.com/api/auth/sso/callback/<providerId>`                                          |
| `<providerId>`        | `oidc-` and 16 characters, made by us. **Copy setup address** in the service's menu copies the whole address |
| Scopes                | `openid email profile`, fixed                                                                                |
| Client authentication | The client secret, by HTTP Basic or in the body, whichever the discovery document offers                     |
| Sign-out address      | None. Signing out of Familiarise does not sign out of the provider                                           |
| Network               | The discovery, token, key and userinfo addresses must be public `https://` on port 443                       |

The settings are at **Settings → Domains and sign-in** in the organisation's dashboard. Only an `OWNER` can change them.

## A free test tenant

Test on the dev site with a domain that you control. A subdomain that only the test uses, such as `sso-test.<your domain>`, keeps real accounts out of it. No mailbox is needed: neither we nor the vendor sends these accounts mail that the test needs.

### Okta

1. Open [developer.okta.com/signup](https://developer.okta.com/signup/). In the Okta Workforce Identity tile, choose **Sign up for Integrator Free Plan**. It needs a business email address that no other Integrator org uses.
2. Open the link in the activation mail and set a password and an authenticator. Your org is `https://integrator-1234567.okta.com`, with your own number.
3. In the Admin Console, add a person under **Directory → People**, with a username and primary email on the test domain, and set a password for them.

The plan allows 10 active users, does not expire, and is deactivated when nobody signs in for 90 days in a row ([limits](https://developer.okta.com/docs/reference/org-defaults/)).

### Microsoft Entra

1. Only a paying customer can add a workforce tenant from the Entra admin center. The free way is a [free Azure account](https://azure.microsoft.com/pricing/purchase-options/azure-account), whose sign-up comes with a tenant called **Default Directory** ([Microsoft's page](https://learn.microsoft.com/en-us/entra/fundamentals/create-new-tenant)). The sign-up asks for a phone number and a payment card, to check who you are.
2. In the [Entra admin center](https://entra.microsoft.com), open **Entra ID → Domain names → Add custom domain** and add the test domain. Publish the TXT record it shows, then select **Verify**. This is a second TXT record, beside ours. Without it `xms_edov` cannot be true, and we refuse the sign-in.
3. Under **Entra ID → Users**, create a person whose user principal name is on the test domain. Fill in their **Email** property too: the `email` claim comes from it.

## Connect Okta

1. **Applications → Applications → Create App Integration → Classic experience.** Choose **OIDC - OpenID Connect** and **Web Application**.
2. Keep the grant type **Authorization Code** only. Leave **Require Demonstrating Proof of Possession (DPoP)** off: we send no such header, and Okta then refuses the token request.
3. For **Sign-in redirect URIs** enter a placeholder on a domain of yours. Remove the sign-out address.
4. Under **Assignments**, allow the people or groups who may use it. A person who is not assigned is stopped by Okta, before us.
5. Save. On the **General** tab, copy the **Client ID** and the **Client secret**.
6. In Familiarise, open **Add one** under Sign-in services and enter:

   | Field                    | Value                                                                  |
   | ------------------------ | ---------------------------------------------------------------------- |
   | Domains it signs in      | The proved domain                                                      |
   | Service address (issuer) | `https://<your org>.okta.com`, without `-admin` and without a last `/` |
   | Discovery address        | `https://<your org>.okta.com/.well-known/openid-configuration`         |

7. From the service's menu choose **Copy setup address** and put it in place of the placeholder in Okta.

This uses Okta's **org authorization server**, which every plan has. An organisation that pays for API Access Management may use a custom one instead: issuer `https://<your org>.okta.com/oauth2/default`, and the same address followed by `/.well-known/openid-configuration`. Do not mix the two: the issuer must be the one in the discovery document.

Okta states `email_verified` on its userinfo endpoint and not in the ID token ([its reference](https://developer.okta.com/docs/api/openapi/okta-oauth/guides/overview/)). We read both places, so no claim has to be added.

## Connect Microsoft Entra

1. **Entra ID → App registrations → New registration.** Choose **Single tenant only**. Leave the redirect address empty.
2. On **Overview**, copy the **Application (client) ID** and the **Directory (tenant) ID**.
3. **Certificates & secrets → Client secrets → New client secret.** Copy the **Value**, which is shown once, and not the Secret ID. It lasts 24 months at most, and sign-in stops on the day it ends, so put that day in the IT team's calendar.
4. **Token configuration → Add optional claim → ID**, and choose `email`.
5. Add `xms_edov` in the same place. If the list does not offer it, open **Manifest** and add it to `optionalClaims.idToken`:

   ```json
   {
     "name": "xms_edov",
     "source": null,
     "essential": false,
     "additionalProperties": []
   }
   ```

   Entra sends no `email_verified`. `xms_edov` says that the tenant has verified the email's domain, and it appears only beside an `email` claim ([Microsoft's reference](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference)).

6. In Familiarise, open **Add one** under Sign-in services and enter:

   | Field                    | Value                                                                                 |
   | ------------------------ | ------------------------------------------------------------------------------------- |
   | Domains it signs in      | Every proved domain of the tenant that people have addresses on                       |
   | Service address (issuer) | `https://login.microsoftonline.com/<tenant ID>/v2.0`                                  |
   | Discovery address        | `https://login.microsoftonline.com/<tenant ID>/v2.0/.well-known/openid-configuration` |

   Use the tenant ID, never `common` or `organizations`: their issuer is a template, and a token never matches it.

7. **Copy setup address**, then in Entra open **Authentication → Add Redirect URI → Web** and paste it.
8. If a person sees "Need admin approval", an Entra administrator grants consent once under **API permissions**.

## Test it

1. A platform `ADMIN` opens the organisation in the back office and approves the provider under **SSO providers**, with a reason.
2. In a private window, open **Sign in**, type the test person's address and leave the field. **Sign in with** the organisation's name appears.
3. Sign in at the vendor. The first stop is **One last step** (date of birth and consent), then the organisation's home.
4. Check **Members**: the person is there as a learner. A waiting invitation to that address gives its own role instead.
5. Sign out and in again: there is no second account and no second membership.
6. An `OWNER` whose address is on the domain signs in the same way. The service then reads **Working**, and only now can work accounts be made the only way in.
7. Try two refusals: a person on another domain, and in Entra a person after `xms_edov` is taken away.

Leave **only work accounts** off until step 6 has passed for the owner who would turn it on.

## What each refusal means

The code is in the address of the sign-in page, as `?error=`. A refusal leaves no new account and no session.

| Code                                                 | What happened                                                                                           | What to do                                                                                                                                               |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_provider` with `token_not_verified`         | The ID token is for another client, issuer or key, or has run out                                       | Compare the client ID and the issuer with the vendor's page, character by character                                                                      |
| `invalid_provider` with another description          | The vendor refused the code: usually a wrong or ended client secret                                     | Make a new secret and use **Change the secret**. In Okta, check that DPoP is off                                                                         |
| `invalid_provider` with `missing_user_info`          | No email came back                                                                                      | Entra: fill the person's **Email** property. Okta: fill the primary email                                                                                |
| `SSO_EMAIL_NOT_VERIFIED`                             | The provider did not say that the email is verified                                                     | Entra: add `xms_edov` and verify the domain there. Okta: the person confirms their primary email                                                         |
| `SSO_EMAIL_DOMAIN_MISMATCH`                          | The email is on a domain that this provider does not cover                                              | Correct the person's email, or prove that domain and add it to the service                                                                               |
| `account not linked`                                 | A Familiarise account with this email never confirmed it, or its domain is not covered by this provider | **Forgot password** confirms the address; then try again. For another domain, see the row above                                                          |
| `SSO_ACCOUNT_ALREADY_LINKED`                         | The person was deleted and made again at the vendor, so their id changed                                | Restore the deleted person at the vendor, or an owner opens a support case and we [remove the old sign-in](../../authentication/sso-identity-removal.md) |
| `SSO_ORGANIZATION_INACTIVE`                          | The organisation is suspended or deactivated                                                            | Settle the suspension. People still use a password or Google                                                                                             |
| `SSO_ID_TOKEN_MISSING`                               | No ID token came back                                                                                   | The app is not an OIDC web application                                                                                                                   |
| `state_mismatch`, `state_not_found`, `invalid_state` | The sign-in was too old, used twice, started in another browser, or the provider was changed meanwhile  | Start again from our sign-in page. A tile in the vendor's own app list cannot start it                                                                   |
| `access_denied`                                      | The vendor stopped the person                                                                           | Assign the person or their group to the app                                                                                                              |
| `STAFF_PASSWORD_SIGN_IN_ONLY`                        | A Familiarise staff account                                                                             | Staff use their password and authenticator                                                                                                               |
| An error page at the vendor about the redirect URI   | The address there is not exactly the copied one                                                         | Copy the setup address again                                                                                                                             |
| No button on the sign-in page                        | The provider is not approved, or does not cover the domain                                              | Approve it, or add the domain                                                                                                                            |

A `REMOVED` or `SUSPENDED` member still signs in to their own account and stays out of the organisation. The provider never brings a membership back.

## Where in code

- `lib/sso/derive-urls.ts` (callback address), `lib/sso/provider-schemas.ts` (scopes), `lib/sso/oidc-discovery.ts` (discovery and its checks), `lib/sso/idp-claims.ts` and `lib/sso/userinfo-claim.ts` (whether the email is verified)
- `__tests__/db/enterprise/sso-sign-in.db.test.ts` runs most of these refusals against a stand-in provider, and `tests/e2e/local/sign-in-with-a-work-account.spec.ts` sets one up in a browser
