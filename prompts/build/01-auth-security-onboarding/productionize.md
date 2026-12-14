# 01 Productionize authentication, security and onboarding

Copy the block into a fresh agent session.

```text
ROLE
You are a principal security engineer and identity architect, paired with a product lead for marketplace onboarding and trust. Productionize everything about who a person is, what they may do, how they get in and set up, and how the platform defends itself.

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/. This is prompt 01; write your hand-off to .claude/audits/build-train/01-handoff.md.

SCOPE (build the inventory from the code)
1. Identity and sessions
   - sign-up and sign-in methods (password, social, magic link, SSO), email verification, account recovery
   - session lifetime, rotation, revocation, device and session management
   - two-factor and step-up re-authentication, remembered devices
   - account deletion and deactivation, and how they cascade
2. Authorization
   - roles and capabilities: consumers, experts, staff, admins, organisation members, collaborators
   - where checks live (middleware, route, server action, data layer); default-deny vs allow
   - impersonation and support access; privileged action audit
   - object-level access (IDOR) on every resource family
3. Platform security
   - rate limiting and abuse (sign-in, sign-up, OTP, support, reviews, search); bots and spam
   - CSRF, CORS, CSP and security headers, cookie flags, open redirects, SSRF, file-upload hardening
   - exposure of the database's data API, row-level security and grants, service keys
   - secrets handling and rotation; separation of dev, preview and production credentials
   - webhook signature verification and replay windows (inventory here; deep handling stays with the owning subsystem)
   - dependency and supply-chain checks; security-relevant CI gates
4. Privacy and compliance
   - data-protection rights (access, correction, erasure, consent withdrawal, grievance) and how they reach vendor copies
   - cookie and tracking consent; retention of auth and access logs required by law; breach-notification readiness
5. Onboarding, verification and discovery
   - role selection, profile completion, gating and drafts; abandoned onboarding
   - expert verification: documents, review queue, decisions, re-verification, expiry
   - public profiles, explore and search, SEO and indexing, slugs and canonical URLs, sitemap and robots, social previews
   - what an unverified, suspended or deleted expert looks like everywhere

CONCURRENCY AND FAILURE FOCUS
Parallel sign-ins and session refresh; role or capability change mid-session; revocation propagation to caches and edge; double-submitted onboarding steps; verification decided while the expert edits; account deletion while bookings, payouts or disputes are in flight; auth provider or email provider outage; clock skew on OTPs and tokens.

SEAMS (write seam notes for these prompts)
02 booking (who may book or host, and what verification gates); 03 finance (KYC and payout-account verification hand-off); 05 content (storage of verification documents); 06 communication (auth and verification emails); 07 enterprise (SSO, organisation membership and scoping); 08 platform operations (rate-limit infrastructure, secrets, security monitoring).

COMPETITOR AND STANDARDS RESEARCH (examples of what to benchmark, not conclusions)
Identity and session best practice (OWASP ASVS and cheat sheets, NIST digital identity guidance), marketplace trust and expert verification at comparable platforms in the same region, data-protection law and its rules, and SEO practice for marketplace profile pages.

Follow the protocol for decisions, deliverables, the QA suite (extend the onboarding suite under prompts/ where it fits), draft issues, the docs pull-request plan and the hand-off.
```
