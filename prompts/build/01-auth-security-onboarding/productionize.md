# 01 Productionize authentication, security and onboarding

Copy the block into a fresh agent session.

```text
ROLE
You are a principal security engineer and identity architect, paired with a product lead for marketplace onboarding and trust. Productionize everything about who a person is, what they may do, how they get in and set up, and how the platform defends itself, for individual learners and experts (B2C) and for organisations (B2B).

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/. This is prompt 01; write your hand-off to .claude/audits/build-train/01-handoff.md.

SCOPE (build the inventory from the code and the schema)
1. Authentication methods
   - email and password: hashing, breach and strength checks, reset flow
   - email one-time codes and magic links (if present)
   - passkeys (WebAuthn): registration, sign-in, conditional UI and autofill, multiple passkeys per account, naming and removal, recovery when every passkey is lost, platform and roaming authenticators, attestation policy, cross-device sign-in
   - social OAuth sign-in: every configured provider, scopes, state and PKCE, email-verified claims, account linking and unlinking rules, takeover risks, token storage and rotation
   - enterprise SSO (SAML and OIDC): provider registration per organisation, domain verification and discovery, just-in-time provisioning, role mapping, enforced SSO for an organisation's members, metadata and certificate rotation, IdP-initiated versus SP-initiated flows, logout
   - two-factor (authenticator app, backup codes) and step-up re-authentication for sensitive actions; how passkeys and SSO interact with two-factor
2. Sessions and accounts
   - session lifetime, rotation, revocation, device and session management, remembered devices
   - email verification, account recovery, email change, account deletion and deactivation and how they cascade
3. Authorization (required section)
   - Find every authorization model in the code: the platform axis (operator authority), the organisation axis (organisation roles and persona grants), the internal back-office axis, and the learner and expert ownership checks on individual resources.
   - Decide whether each needs an explicit matrix. Where a matrix exists, verify it is current with the latest schema and role model, and that it is exhaustive: every route, server action, export and job maps to a cell, and every cell is enforced and marked tested or untested.
   - Produce an exhaustive B2C object-level access matrix: each resource family × the actor's relationship to it (owner learner, host expert, co-host, attendee, organisation member, staff, admin, anonymous) × each action (view, create, change, cancel, delete, export, moderate). Name the guard behind each cell and flag the gaps, including IDOR risks.
   - Hand the matrix to later prompts: 02–06 add the cells for their own resources; 07 verifies the B2B matrix.
   - Impersonation and support access; privileged-action audit; where checks live (middleware, route, server action, data layer); default-deny versus allow.
4. Platform security
   - rate limiting and abuse (sign-in, sign-up, codes, passkey ceremonies, support, reviews, search); bots and spam
   - CSRF, CORS, CSP and security headers, cookie flags, open redirects, SSRF, file-upload hardening
   - exposure of the database's data API, row-level security and grants, service keys
   - secrets handling and rotation; separation of dev, preview and production credentials and OAuth or SSO apps
   - webhook signature verification and replay windows (inventory here; deep handling stays with the owning subsystem)
   - dependency and supply-chain checks; security-relevant CI gates
5. Privacy and compliance
   - data-protection rights (access, correction, erasure, consent withdrawal, grievance) and how they reach vendor copies
   - cookie and tracking consent; legally required retention of auth and access logs; breach-notification readiness
6. Onboarding, verification and discovery
   - path selection (learner, expert, organisation), profile completion, gating and drafts; abandoned onboarding
   - expert verification: documents, review queue, decisions, re-verification, expiry
   - public profiles, explore and search, SEO and indexing, slugs and canonical URLs, sitemap and robots, social previews
   - what an unverified, suspended or deleted expert looks like everywhere

CONCURRENCY AND FAILURE FOCUS
Parallel sign-ins and session refresh; a passkey added or removed in one tab while another signs in; an OAuth callback replayed or arriving after the account was linked elsewhere; SSO enforced while a member holds a password session; role or persona change mid-session; revocation propagation to caches and edge; double-submitted onboarding steps; verification decided while the expert edits; account deletion while bookings, payouts or disputes are in flight; identity provider, OAuth provider or email provider outage; clock skew on codes and tokens.

SEAMS (write seam notes for these prompts)
02 booking (who may book or host, verification gates, booking cells of the matrix); 03 finance (KYC and payout-account verification, money cells of the matrix); 05 content (verification documents storage, content cells); 06 communication (auth and verification emails, chat and support cells); 07 enterprise (SSO per organisation, membership, the B2B matrix); 08 platform operations (rate-limit infrastructure, secrets, security monitoring).

RESEARCH (per the protocol: competitors, standards and better systems, examples not conclusions)
OWASP ASVS and cheat sheets; NIST digital identity guidance; FIDO Alliance and passkey UX guidance and how leading consumer and B2B products roll out passkeys; enterprise SSO practice in B2B SaaS; the authentication library's own security guidance; marketplace trust and expert verification at comparable platforms in this region; data-protection law; SEO practice for marketplace profile pages.

QA SUITE
Extend the onboarding suite under prompts/ and propose an authentication and authorization suite: one case per sign-in method (including passkeys, each OAuth provider and SSO), plus matrix-driven access cases, with database assertions.

Follow the protocol for decisions, deliverables, draft issues, the docs pull-request plan and the hand-off.
```
