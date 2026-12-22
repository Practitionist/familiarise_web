## Resend: new features worth a look (research from vendor emails, Feb-Dec 2026)

Resend's monthly emails announce a metrics API, managed suppression lists, its own sending infrastructure (Forge) and a bigger free tier that fit our email relay and backlog screen; our own quota alerts show the free daily cap is a real launch risk.
No breaking change or deadline was announced. Priorities are suggestions. Plan and price details were not verified against Resend's public pricing page.

### Owner's triage (18 December 2026)

| Decision | Item | Priority and size | Where it goes |
|---|---|---|---|
| Adopt | Require MFA for every member of the Resend team | P2, a dashboard switch | the owner flips it (Resend dashboard, team settings); no code |
| Adopt | Read and write Resend's own suppression list in bounce and erasure handling | P2, S to M | a follow-up PR after the relay fidelity PRs |
| Already tracked | Free-plan daily quota: mail is held until the reset, pay-as-you-go stays off, Pro before launch | P1 at launch | #3616, #3613 |
| Not now | Email Metrics API in System health, Forge sending engine, link checker, OTP header | P3 | stay listed below; no work planned |

### Email sending and deliverability

| Feature | What it does | Where it would help in this app | Needs | Priority | Source |
|---|---|---|---|---|---|
| Daily quota of 100 emails on the free plan | Three alerts on 1 Dec 2026 (80%, 100%, 200%) said requests are no longer processed once the daily quota is exceeded | Not a feature, a launch risk: our relay's "held because quota used up" path will trigger at pre-launch volumes and certainly at launch. Decide the paid plan before go-live. The alerts name a team called Practitionist, so confirm it is the account Familiarise uses | Paid plan | P1 | Resend quota alert emails, Dec 2026; https://resend.com/settings/billing |
| Email Metrics API | Headless analytics: send volume, unsubscribe rate and more, grouped or filtered by period, domain, broadcast or email | Feed the System health / email backlog screen from Resend instead of counting ourselves | API key | P2 | Email "Bigger free tier, metrics API, and MCP spec support", Sep 2026; https://resend.com/changelog/email-metrics-api |
| Managed suppression lists | See, manage and automate the list of suppressed addresses (hard bounces, spam complaints) via API | Our erasure and bounce handling: we can read and add suppressions instead of inferring them from webhooks | API (the MCP tools also expose it) | P2 | Same Sep 2026 email; https://resend.com/changelog/suppression-list-support |
| Resend Forge (own sending infrastructure) | Resend's own MTA on IP blocks it owns; median inbox delivery 0.7 s vs 1.4 s on the legacy engine; switch with no code change | Faster transactional mail (invitations, receipts). Check the plan and any region effect before enabling | Activation in dashboard | P3 | Emails "Inboxes for agents...", Oct 2026 and "BFCM live tracker...", Dec 2026; https://resend.com/features/forge |
| Email API rebuilt in Go | About half the median latency, same errors, idempotency rules and rate limits | Nothing to change; useful when tuning our 4xx and retry handling because error behaviour is stated to be unchanged | None | P3 | Email "BFCM live tracker...", Dec 2026 |
| 3 verified domains on the free tier, any region | Free teams can verify up to three domains | Separate sending domains for transactional and newsletter mail | Free plan | P3 | Email, Sep 2026; https://resend.com/changelog/three-domains-on-the-free-tier |
| Link checker | Checks for broken, missing and placeholder links before a broadcast or template publish | Newsletter broadcasts and templates | Dashboard | P3 | Email, Sep 2026; https://resend.com/changelog/link-checker |
| Email verification and OTP-Token header | Proposal to let Gmail show a copy-code button; Resend documents how to send the header today | Sign-in or invitation codes | Header on sends | P3 | Email "BFCM live tracker...", Dec 2026; https://resend.com/blog/the-future-of-email-verification |

### Account security and operations

| Feature | What it does | Where it would help in this app | Needs | Priority | Source |
|---|---|---|---|---|---|
| Team-wide MFA enforcement | Admins can require MFA for all members; API keys keep working | Protects the account that can send mail as us | Dashboard setting | P2 | Email, Dec 2026; https://resend.com/changelog/team-mfa-enforcement |
| Leaked API key auto-revocation (TruffleHog) | Live keys found in public images or packages are revoked and admins emailed | Nothing to do; know that a revoked key will break sends and the relay will see auth errors, not 4xx content errors | None | P3 | Email, Dec 2026; https://resend.com/changelog/trufflehog-secrets-revocation-program |
| SSO | Sign in through an identity provider | Only if the team grows; paid add-on on Scale | Scale plan or Enterprise | P3 | Email, Oct 2026; https://resend.com/changelog/sso |

### Tooling

| Feature | What it does | Where it would help in this app | Needs | Priority | Source |
|---|---|---|---|---|---|
| Remote MCP server with OAuth and the 2026-07-28 MCP spec | Manage Resend from agents without API keys in config | Already in use in these sessions; the new "New app connected" emails are this OAuth flow | OAuth grant | P3 | Emails Jul and Sep 2026 |
| Resend CLI 2.0, Automations, open-source editor | Terminal control, workflow automations, editor | Possible later for lifecycle mail; we send through our own relay today | Resend plan | P3 | Email, Apr 2026 |

### Deprecations and deadlines we must act on

None announced in the emails read. Subprocessor list updates (Turbopuffer, TypeSafe AI, Jul and Oct 2026) may need a line in our privacy records.

### Not useful for us, and why

- Inboxes for agents and teams: we do not read inbound mail in the app.
- Resend Forward conference, Builder Stories videos, BFCM tracker, 6 million users post: marketing.
- Laravel Cloud, Stripe Projects and v0 integrations: not our stack.
- Resend for Nonprofits: not applicable.
- Agent plugins standard, Mention in chats, Claude plugin: developer tooling only.

---
_Generated by [Claude Code](https://claude.ai/code)_
