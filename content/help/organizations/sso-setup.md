---
title: How do we set up OIDC SSO?
excerpt: Domain claims and OIDC provider setup.
updated: December 2026
contactCategory: enterprise
related:
  - organizations/members-roles
  - getting-started/sso-sign-in
order: 4
---

## Setup path

An owner of the organisation does this under Settings, Domains and sign-in, in this order.

- Add your email domain and publish the DNS record we show. A domain that you have proved cannot be claimed by another organisation.
- Create a web application for OpenID Connect (OIDC) in your sign-in service, such as Okta, Microsoft Entra or Google Workspace.
- Add it to Familiarise with its issuer, client ID, client secret and discovery address. Then choose Copy setup address and enter that address as the redirect URI in your sign-in service.
- We check it and email the owners when it is ready.
- Sign in with it once as an owner. After that you can make work accounts the only way in.

## Who joins

People who sign in this way for the first time join as learners, unless an invitation gives them another role.

## Microsoft Entra

Add the optional claims email and xms_edov to the ID token, and verify your domain in Entra. Without them we cannot tell that an email address is yours, and the sign-in is refused.
