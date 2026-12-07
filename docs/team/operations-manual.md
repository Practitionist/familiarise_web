# Familiarise Operations Manual — Running the Platform as a Solo Founder with Interns

> **Who this is for.** The owner, who holds the **Admin** role, and the interns, who hold the **Staff** role.
> **How it is written.** Plain language first. Each section ends with a "Go technical" pointer for when you want the engineering detail.
> **Written:** 2026-12-07. It was compiled by reading the code and docs, not by testing production. Re-check anything marked _owner step_ or _not built_ before you rely on it.

---

## Contents

1. [How to read this manual: the P0–P3 scale](#1-how-to-read-this-manual-the-p0p3-scale)
2. [The platform in one page](#2-the-platform-in-one-page)
3. [Read this before anything else: eight things that are true today](#3-read-this-before-anything-else-eight-things-that-are-true-today)
4. [Who does what: Admin and Staff](#4-who-does-what-admin-and-staff)
5. [The operating rhythm: daily, weekly, monthly, quarterly, yearly](#5-the-operating-rhythm-daily-weekly-monthly-quarterly-yearly)
6. [The 28 subsystems, one by one](#6-the-28-subsystems-one-by-one)
7. [Chaos engineering: what can go wrong, most common to rarest](#7-chaos-engineering-what-can-go-wrong-most-common-to-rarest)
8. [Incident playbook: what to do when something breaks](#8-incident-playbook-what-to-do-when-something-breaks)
9. [Vendors, quotas and bills that can surprise you](#9-vendors-quotas-and-bills-that-can-surprise-you)
10. [Owner-only steps and things that are not built yet](#10-owner-only-steps-and-things-that-are-not-built-yet)
11. [Glossary](#11-glossary)
12. [Go technical: where the detail lives](#12-go-technical-where-the-detail-lives)
13. [Deprecated & Superseded Approaches](#deprecated--superseded-approaches)

---

## 1. How to read this manual: the P0–P3 scale

Every problem in this manual has a severity, so you and the interns sort problems the same way.

| Level | Plain meaning | Examples | Who responds | How fast |
| --- | --- | --- | --- | --- |
| **P0 — Stop everything** | Money is being lost or charged wrongly, a legal deadline is about to be missed, personal data has leaked, or the site is down for everyone. | A customer paid and money is stuck with no booking for days; a chargeback deadline is today; checkout refuses everyone; a data breach. | **Admin**, immediately. Staff escalate the moment they see it. | Start within 15 minutes; contain within 1 hour. |
| **P1 — Fix today** | A real customer is blocked, or a legal clock has started but there is still time. | A buyer paid but the booking hasn't appeared; an expert disputes a no-show; a complaint is near its 24-hour answer deadline. | Staff handle it if it is within their permissions; otherwise Admin. | Same working day (aim for under 4 hours). |
| **P2 — Fix this week** | Something works badly, but there is a workaround and nobody is losing money. | A refund is pending for an hour; a recording copy is retrying; an expert's earnings are held for a reason we must clear. | Staff, with Admin for money steps. | Within 2–3 working days. |
| **P3 — Explain or ignore** | The system is working as designed, or it is cosmetic. Usually the answer is to explain a rule to a customer. | "Slot already booked"; "plan price below the floor"; "link expired, resend it". | Staff. | When convenient; answer the customer kindly. |

**The golden rule for interns:** if money, the law, or personal data is involved and you are not sure, **treat it as a P0 and tell the Admin**. Over-escalating is cheap. Under-escalating is not.

**The second golden rule:** the platform has "doors". These are buttons in the back office that move money or change state safely and leave an audit trail. **Never fix money or bookings by editing the database by hand.** If no door exists for what you need, that is an engineering task, not an ops task.

---

## 2. The platform in one page

**What Familiarise is.** A marketplace where **experts** (also called consultants or hosts) sell knowledge to **learners** (consultees):

- **1:1 sessions:** a single consultation, or a **plan** of several weekly sessions.
- **Trials:** a cheap first session.
- **Classes:** a group, multi-session course.
- **Webinars:** a group, one-off event.
- **Digital products:** files and videos to download.

Every session happens on the platform's own video and chat. Payments are in Indian rupees through **Razorpay**. Experts are paid out through **RazorpayX**.

**The cast:**

| Who | What they do on the platform |
| --- | --- |
| **Learner** | Browses Explore, books and pays, joins sessions, leaves reviews, asks Support for help. |
| **Expert** | Gets verified, sets hours, publishes plans, runs sessions, gets paid weekly. |
| **Organisation** | A company or institute that sponsors its members' learning (wallet, invoice or licences), or hosts its own experts. |
| **Staff (interns)** | Run support: answer cases, verify experts, moderate reports, triage bookings, make small refunds. |
| **Admin (you)** | Everything Staff do, plus: larger refunds, payouts, chargebacks, bans, organisations, background jobs, maintenance mode, compliance, and platform settings. |

**The "robots".** About 80 background jobs do most of the routine work. They run on a timer every 5 minutes (the "ticker"). They:

- expire unpaid holds and confirm late payments;
- retry failed refunds and emails;
- decide whether a session really happened;
- release expert earnings and batch the weekly payouts;
- produce tax registers;
- send you a **daily digest email** at about 09:20 IST.

**The outside services the platform depends on:**

| Service | What it does for us |
| --- | --- |
| Supabase | The database. |
| Upstash Redis | Fast switches and rate limits. |
| Netlify | The hosting. |
| Stream | Chat and video. |
| Razorpay / RazorpayX | Taking money in and paying experts out. |
| Resend | Email. |
| Novu | In-app bell notifications. |
| Cloudflare R2 | File storage. |
| Sentry | Error tracking. |
| Better Stack | Uptime and job monitoring. |

When one of these has a problem, a part of the platform has a problem. Section 7 walks through each.

---

## 3. Read this before anything else: eight things that are true today

The research for this manual found these facts. Each one changes how you operate tomorrow morning.

1. **The background jobs are switched OFF on purpose (pre-launch).** Since 5 November 2026 the whole job fleet has been paused: a switch called `ops:active_cron_platform` is set to `paused-prelaunch`. Until you switch it back on:
   - **nothing runs by itself**: no expiring holds, no refund retries, no payout batches, no SLA reminders, no breach-deadline alerts;
   - the job monitors are paused too, so **nothing will alert you that jobs aren't running**;
   - to run a job by hand, go to **System Jobs → Run now** (Admin only).

   Resuming the fleet is **step 1 of going live**.
2. **There is one database for development, previews and production.** A mistake in a test environment can change real data. Splitting the database is a launch gate: it must be done before real money flows.
3. **Email to real customers is held.** `EMAIL_DELIVERY_MODE` is not `live`, so mail to anyone outside the company's own domain or the allow-list is parked as `held:pre-launch`. Flipping it is a go-live step. Forgetting it after launch is a **P0**, because customers get no receipts, codes or reminders.
4. **You are probably the only Admin. That is a single point of failure.**
   - If you lose your phone's authenticator and backup codes, **there is no in-app way back in**; an engineer must fix the database.
   - Many money safety-nets (a "second admin approves" step above ₹25,000) switch off when there is only one admin.

   **Recommendation:** create a second Admin account, for example a co-founder, a trusted advisor, or a sealed "break-glass" account kept offline.
5. **The database is on Supabase's free plan.**
   - There are **no backups** and no uptime promise.
   - The project pauses itself after a week of no activity.

   Move to the Pro plan before any real customer data exists.
6. **Legal deadlines are close.**
   - The **dark-pattern self-audit certificate** must be signed by **31 December 2026**, because the E-Commerce Amendment Rules apply from 1 January 2027.
   - The domain **familiarisenow.com expires on 13 January 2027.** Renew it now and turn on auto-renew.
7. **Several safety alarms are blind.**
   - The Sentry "is the error tracker still receiving errors?" canary skips every day because a token (`SENTRY_STATS_TOKEN`) is not set.
   - Sentry's free plan is 5,000 errors a month. When it fills up, errors are **silently dropped**. This happened from 22 September to 19 October 2026.
8. **Staff cannot be permanently removed.**
   - When an intern leaves, you can only **Suspend** them for up to 365 days, and the suspension lifts itself after that.
   - Put a calendar reminder to re-suspend, or ask an engineer to change their role.

---

## 4. Who does what: Admin and Staff

### 4.1 Where the back office is

- **Admin console:** `/dashboard/admin/…`. It opens on **Home → Needs attention**.
- **Staff console:** `/dashboard/staff/…`. It opens on the **Support inbox**.

The two consoles are the same pages. What you can see and click depends on your role. An Admin opening the staff console sees exactly what an intern sees, which is a handy way to check what your interns can do.

### 4.2 The permission map in plain words

| Area | Staff (interns) | Admin (you) |
| --- | --- | --- |
| **Support cases** | Full: answer, request evidence, decide, read a booking's chat (audited, with a reason), join a chat visibly as "Familiarise Support". | Same, plus legal hold, voiding a recommendation, escalating to engineering. |
| **Expert verification** | Full: approve, reject, ask for more info. | Same, plus organisation verification. |
| **Moderation** | Warn, dismiss, exclude a review from scores, take down a digital product. | Same, plus **ban, suspend, lift ban, remove content**. |
| **Appointments** | Reschedule, platform-cancel (with refund within limits), set and confirm session outcomes, grant make-ups for classes, allow a removed attendee back. | Same, plus whole-series cancels, "Settle now", skip make-up. |
| **Refunds** | Only through a support case or a platform cancel, and only up to **₹5,000 per payment** and **₹50,000 per intern per rolling 24 hours**. | Any amount, through **Money → Refunds → Issue refund**. |
| **Money pages** | Read-only: payments, refunds, disputes, payouts, invoices (so they can answer "where is my money?"). | Execute: payouts, chargebacks, invoices, earnings holds, reconciles, fee schedules, referral credits. |
| **Recordings** | See details (status, size, expiry). **Cannot play** a recording. | Can play. Every view is logged. |
| **Organisations, leads, announcements, newsletter send** | No (newsletter: triage the list only). | Yes. |
| **System jobs, maintenance mode, stuck work, compliance (erasure, breaches, failed emails), TDS** | No. | Yes. |
| **Team** | See the roster. | Add staff, suspend, reactivate, reset 2FA. |

Every action that changes something asks for a **reason**. Money actions also ask you to **re-confirm your sign-in within the last 15 minutes** (this is called "step-up"). Everything lands in **Money → Audit log**, where interns see only their own rows.

### 4.3 Onboarding an intern (Admin, about 10 minutes)

1. Go to **Team → Add staff**. Enter their email, name, role (Staff) and a reason.
2. They get a **"set your password" link that lasts 30 minutes**. If it expires, use **Resend setup link**.
3. On first sign-in they must set up an **authenticator app** (Google Authenticator, 1Password, etc.). Nothing works until they do. Tell them to **save their backup codes**.
4. They accept the data-protection consent the first time they open the back office.
5. Give them this manual and the **Platform Testing Playbook** (`docs/team/platform-testing-playbook.md`). Have them practise on a **preview** environment with the QA accounts. Note that previews share the production database today, so practise only read-only actions until the split is done.
6. For the first two weeks, review their entries in **Money → Audit log** weekly.

**What can go wrong**

| What happens | Severity | What to do |
| --- | --- | --- |
| The setup link expired | P3 | Resend setup link. |
| "Email already has an account" (409) | P3 | You cannot promote an existing user in the app. Use a different email, or ask an engineer. |
| An intern lost their phone but has backup codes | P3 | They sign in with a backup code and create new codes in Settings. |
| An intern lost their phone **and** their backup codes | P1 | Verify who they are on a video call, then **Team → Reset 2FA**. |
| An intern is locked out after 10 wrong codes | P3 | Wait 15 minutes. |

### 4.4 Offboarding an intern (Admin, the same day they leave)

1. **Team → Suspend** for 365 days. This ends all their sessions immediately.
2. Add a calendar reminder for 11 months out to re-suspend them or have their role changed.
3. If they had access to any vendor dashboard (Netlify, Supabase, etc.), remove the seat and rotate the shared secrets they saw. See the secret-rotation runbook, `docs/maintenance/09-secret-rotation-runbook.md`.
4. If you suspect a compromised account, treat it as a **P0**: suspend first, ask questions later.

---

## 5. The operating rhythm: daily, weekly, monthly, quarterly, yearly

### 5.1 The daily routine

**Admin — morning, about 20–30 minutes:**

1. **Read the daily ops digest email** (about 09:20 IST). It **always** arrives, so **if it doesn't arrive, that is itself an alarm** (P2). Check email delivery and the job switch. Look for:
   - overdue jobs and "config skips";
   - held or dead-lettered emails;
   - the age of the oldest item in each queue;
   - the last webhook from Razorpay and Stream;
   - Upstash usage (flagged from 70%);
   - paused or muted monitors;
   - the GST turnover alarm (₹15 lakh).
2. **Home → Needs attention.** Work any tile with a number on it:
   - Support inbox
   - Reports
   - Verifications
   - **Refunds for a human**
   - **Open disputes**
   - **Payouts to approve**
   - Compliance
3. **Stuck work.** Every item here is something the robots gave up on:
   - refunds owed;
   - captures parked or with nowhere to go;
   - automatic refunds that gave up;
   - "fully refunded but booking still live";
   - payouts in trouble;
   - dunning notices not sent;
   - disputes near their deadline;
   - webhooks not processed;
   - dead emails and bells.
4. **Disputes:** any chargeback whose response is due within 72 hours gets evidence **today** (P0 if it is due within 24 hours).
5. **Compliance tab:**
   - any data-breach row with its 72-hour clock running;
   - any erasure request;
   - failed emails to replay.
6. **Pre-launch only:** in **System Jobs**, press **Run now** on the jobs that matter for any real activity. At minimum:
   - `reconcile-payment-status`
   - `retry-auto-refunds`
   - `expire-stale-requests`
   - `support-sla-sweep`
   - `auto-complete-appointments`
   - `retry-failed-emails`
   - `drain-notification-outbox`

**Staff — through the day, in shifts:**

1. **Support inbox**, worked in order of SLA:

   | Priority | Typical cases | Answer within | Resolve within |
   | --- | --- | --- | --- |
   | URGENT | Safety | 2 hours | 1 day |
   | HIGH | No-shows, double charges, refunds ₹500 or more, appeals | 8 hours | 3 days |
   | Normal | Everything else | 24 hours | 7 days |

   **Legal takedown cases have clocks as short as 2–3 hours.** Read the deadline on the case.
2. **Verification queue**, oldest first. Every rejected document needs a reason code.
3. **Moderation reports.** Escalate anything needing a ban or content removal to the Admin.
4. **Appointments → "Sessions that need a decision".** Clear anything older than 72 hours. These block experts' pay.
5. **Recordings → "needs attention" filter.** A recording whose copy keeps failing is lost after 14 days.
6. **Products → reported filter.**
7. **Feedback inbox** (general product feedback).

### 5.2 The weekly routine

| Day | Who | Task |
| --- | --- | --- |
| **Monday** | Admin | **Payouts.** The batch is created Monday evening (UTC). Approve payouts of ₹5,000 or more under **Money → Payouts** and check `process-payouts` ran. Smaller ones approve themselves. Also check organisation payouts (they need co-approval over ₹50,000). |
| Monday | Admin | Review earnings **held over 7 days** (Money → Earnings) and release or resolve each by its reason. |
| Wednesday | Admin | Read **Money → Audit log** for the week, especially intern refunds and the Support spend tab. |
| Wednesday | Staff lead | Review **expert strikes** and class reliability flags; look for patterns (same expert no-showing). |
| Thursday | Admin | **Vendor usage check:** Sentry (5k errors a month), Resend (100 a day on free), Novu (10k runs a month), Stream minutes and active users, Upstash budget. |
| Thursday | Admin | Check the Better Stack monitors are **"up", not "paused"**, and that the ticker heartbeat is green. |
| Friday | Staff | Held referrals queue (release or void); waitlist complaints; newsletter list triage. |
| Friday | Admin + Staff | 30-minute retro: the top 5 support themes of the week, and what we should change (copy, rules, FAQs). |

### 5.3 The monthly routine

| When | Task |
| --- | --- |
| **1st** | Vendor meter check (billing guardrails): Netlify invocations vs 125k, GitHub Actions minutes, R2 storage, Stream, Novu, Resend, Sentry. |
| 1st | Check `settle-invoice-accruals` produced one invoice per invoiced organisation; check `expire-referral-credits` ran. |
| **2nd** | The **GST outward register** CSV is ready (once GST-registered). Send it to the accountant, who files **GSTR-1 by the 11th**. GSTR-3B is prepared by the accountant; no job produces it. |
| **By the 7th** | **Deposit last month's TDS** (by 30 April for March). This is a manual bank step with the accountant. |
| Mid-month | Roster audit: everyone on Team has 2FA, and no suspension is about to lapse. |
| Mid-month | Review active discount codes (uses and expiry) and the referral budget vs spend. |
| Month-end | Owner reconciliation: compare the platform's "gateway clearing" balance with Razorpay's settlement report; review ledger findings. |
| Month-end | Spot-check Explore for stale or empty expert profiles; spot-check the verification document log. |

### 5.4 Quarterly and yearly

| When | Task |
| --- | --- |
| **5th of Jan / Apr / Jul / Oct** | Download the **TDS quarterly draft** (Admin, from the TDS page or API). The accountant files **Form 26Q** (renamed **Form 140** from FY 2026-27) by **31 July, 31 October, 31 January and 31 May**. |
| Quarterly | Review the platform fee schedule and price floors (values live in Notion, Finance Lever Register). |
| Quarterly | Run a **game day**: pick 2–3 scenarios from Section 7.3 and rehearse them on a preview. |
| March and November | Before the US/EU clock changes, warn experts outside India with early-morning or overnight hours. India has no daylight saving. |
| **Every 6 months** | Rotate the Supabase `postgres` password and `CRON_SECRET`. `CRON_SECRET` lives in **three places**: Netlify, the Better Stack monitor header and the Sentry monitor header. |
| **Yearly** | Rotate the Razorpay, BetterAuth, Stream, Resend, Novu, R2 and monitoring tokens, OAuth and Turnstile keys (`docs/maintenance/09-secret-rotation-runbook.md`). |
| Yearly | Renew domains: **familiarisenow.com expires 2027-01-13**, practitionist.com 2027-02-02. |
| **30 November** | Last day to issue GST credit notes for the previous financial year. After this, refunds get a note with no tax. |
| **31 December (yearly; first time 2026)** | Sign the **dark-pattern self-audit**; publish the compliance certificate. |
| Yearly | Razorpay marketplace self-declaration; privacy-policy change notice. Payees' TDS certificates (Form 16A / Form 131) are done by the accountant; this is not built in the app. |
| ~13 May 2027 | The main DPDP (data protection) duties start. Self-serve data requests, multilingual notices, a processor register and a named grievance officer must be in place. |

### 5.5 Event-driven legal clocks (keep these on a sticky note)

| Event | Deadline |
| --- | --- |
| Customer grievance | Acknowledge in **24 h**, resolve in **7 days** |
| Personal-data breach → Data Protection Board | **72 h** (alerts at 60 h and 72 h) |
| Cyber incident → CERT-In | **6 h** |
| Unlawful content takedown | 36 h; legal takedown **3 h**; intimate imagery **2 h** |
| Chargeback evidence to Razorpay | About **7 days** from the notice; alerts at 72 h and 24 h before |
| Card refund reaching the customer | 7 working days |
| GST registration after crossing ₹20 lakh turnover | Within 30 days |
| MSME supplier payments (expert payouts to MSMEs) | 15 / 45 / 60 days; the digest warns |

---

## 6. The 28 subsystems, one by one

Each subsystem has the same five parts:

- **In plain words:** what it does.
- **Where:** the back-office page (`/dashboard/<admin|staff>/…`) and who may act there.
- **Routine:** recurring tasks.
- **Robots:** the background jobs involved.
- **What can go wrong:** a table ordered from **most common to rarest**. The "Fix" column names the runbook to open when you want the technical steps.

The 28 subsystems in 7 groups:

| Group | Subsystems |
| --- | --- |
| A. People & access | 1 Sign-in · 2 Operator team & roles · 3 Expert onboarding & verification |
| B. Catalogue & booking | 4 Profiles, Explore, plans & availability · 5 Booking · 6 Rescheduling, cancellations & session outcomes · 7 Time zones & calendars |
| C. Money | 8 Checkout & payment capture · 9 Pricing, discounts & platform fee · 10 Ledger, earnings & reconciliation · 11 Refunds & chargebacks · 12 Payouts & TDS · 13 GST invoices & tax documents · 14 Digital products |
| D. B2B & teams | 15 Organisations (enterprise) · 16 Collaborators / co-presenters |
| E. Live experience | 17 Chat · 18 Video meetings & attendance · 19 Recordings & file storage |
| F. Communication & community | 20 Notifications & email · 21 Growth (newsletter, announcements, waitlist, referrals) · 22 Reviews & feedback · 23 Support cases · 24 Moderation, trust & safety |
| G. Platform & governance | 25 Compliance (DPDP, erasure, retention, breaches) · 26 Background jobs (the ticker) · 27 Monitoring & alerting · 28 Infrastructure, hosting & maintenance mode |

---

### A. People & access

#### 1. Sign-in (identity)

**In plain words.**

- **Customers and experts** sign in with a password, Google, GitHub, or their company's single sign-on (SSO).
- **Operators** (you and the interns) must use a password **plus** a 6-digit authenticator code, or a passkey.
- **Operator sessions** last at most 12 hours and end after 2 idle hours.
- **Abuse protection:**
  - wrong-password throttles;
  - rate limits;
  - Cloudflare **Turnstile** (the "are you human" check) on sign-up, forgot-password and code resend.

**Where.**

- Look a person up in **Users → (user)**, the "User 360" view.
- Turning SSO enforcement off for a company is on **Organizations** (Admin).
- Each operator manages their own passkeys and backup codes in **Settings**.

**Routine.** Weekly: glance at Sentry for sign-in errors. Monthly: confirm production uses real Turnstile keys and the real auth secret.

**Robots.** None specific. Sign-in codes and reset links are **never** re-sent automatically; the user asks again.

**What can go wrong**

| # | What happens | Sev | How you notice | Fix |
| --- | --- | --- | --- | --- |
| 1 | A customer is temporarily locked out after wrong passwords (30 s after 10 failures, 2 min after 20) | P3 | Ticket | Wait, or use "Forgot password", which clears the counter. |
| 2 | A browser privacy extension blocks the Turnstile check, so sign-up or reset fails | P3 | Ticket ("verification failed") | Disable the extension or use another browser. |
| 3 | A verification code or reset email never arrives | P1 | Ticket; Stuck work "emails overdue" | Check Resend is working and not over quota. The user requests a new code. Max 5 of each auth email per person per day. |
| 4 | Google or GitHub is down | P2 | Several tickets | Users with a password, or using Forgot password, still get in. |
| 5 | A company's SSO provider is down, or refuses a user's claims | P1 for that org | Org admin ticket | Tell the customer. If it lasts, the Admin turns SSO enforcement off. `docs/authentication/sso.md` §6. |
| 6 | The database hiccups: "We couldn't confirm your session" | P2 | Many users at once | Check Supabase health. Usually self-heals. |
| 7 | Redis (Upstash) is down or over budget, so rate limits stop working | P2 | Digest; Upstash alert | Raise the budget or restore Redis. Sign-in still works, just less protected. |
| 8 | **Turnstile test keys left on production**: all sign-ups and resets fail | **P0** | Log warning `AUTH_CAPTCHA_TEST_KEYS_IN_PRODUCTION` | Owner sets the real keys in Netlify and redeploys. |
| 9 | **The auth secret (`BETTER_AUTH_SECRET`) is changed or lost**: everyone is signed out and operator authenticators stop working | **P0** | Mass sign-outs | Never change it in place; rotate through the documented two-secret method. Engineer task. |
| 10 | The SSO encryption key is missing: SSO users can't sign in | P1 | SSO tickets | `docs/enterprise/50-operations/02-runbooks.md` §SSO secret key rotation. |

_Go technical:_ `docs/authentication/failure-modes.md`, `rate-limiting-and-abuse.md`, `staff-onboarding.md`.

---

#### 2. Operator team & roles

**In plain words.** Operators are created **only** by an Admin. Staff are interns and employees with turnover, so anything irreversible (bans, role changes, big money) is concentrated on the Admin.

**Where.**

- **Team:**
  - anyone can view;
  - Admin can **Add staff** (up to 20 an hour), **Resend setup link**, **Suspend** (1–365 days), **Reactivate** and **Reset 2FA**.
  - You cannot suspend yourself or the last admin.
- **Users:**
  - Staff and Admin can read;
  - Admin alone can **Ban**, **Suspend 7 days** and **Lift ban**.
- **Money → Audit log:** every operator action.

**Routine.** Weekly: read the audit log. Monthly: roster audit (2FA on, no expiring suspensions).

**What can go wrong**

| # | What happens | Sev | How you notice | Fix |
| --- | --- | --- | --- | --- |
| 1 | The setup link expired (30 min) | P3 | The intern tells you | Resend setup link. |
| 2 | An intern locked out after 10 wrong codes | P3 | Lockout email | Wait 15 minutes. |
| 3 | An intern lost their phone, but has backup codes | P3 | — | Sign in with a backup code; create new codes. |
| 4 | An intern lost their phone **and** their codes | P1 | — | Verify identity on a video call, then Reset 2FA. `docs/enterprise/50-operations/02-runbooks.md` §Lost authenticator. |
| 5 | An intern leaves, or an account may be compromised | P1 (P0 if compromised) | — | Suspend immediately. §Staff off-boarding in the same runbook. |
| 6 | A suspension quietly expires after 365 days and the ex-intern can sign in again | P2 | Calendar reminder (yours) | Re-suspend, or have an engineer change the role. |
| 7 | You want to make an existing customer into Staff (409 "already has an account") | P3 | — | Not possible in-app; use a new email or an engineer. |
| 8 | **The only Admin loses their authenticator and backup codes** | **P0** | You can't get in | No in-app recovery; an engineer clears the 2FA record in the database. **Prevent this: keep two Admins, and store backup codes offline.** |

---

#### 3. Expert onboarding & verification

**In plain words.**

- An expert completes the onboarding wizard and uploads identity and credential documents.
- Their profile goes **Under review**.
- Until they are verified, they can build and publish plans, but **nobody can see or book them**.
- Your team approves, rejects, or asks for more information.
- **"Needs info" timing:**
  - after **3 rounds** of "needs info" you must decide (approve or reject);
  - an unanswered "needs info" request gets a reminder at day 7 and is auto-rejected at day 14.

**Where.** **Verification** (Staff and Admin):

- **Experts** tab, oldest first.
- **Documents** tab, the review log.
- **Organizations** tab, Admin only.

Each rejected document needs a reason code (unclear scan, expired, name mismatch, missing page, wrong type, other). Un-verifying an already-verified expert happens through **Moderation**; it stops their new sales immediately, but paid sessions still run.

**Routine.**

- Daily: clear the queue, oldest first.
- Weekly: look for requests near day 7 or day 14.
- Monthly: spot-check the document log.

**Robots.**

- `sweep-verification` (daily): reminders, auto-rejects, and deletes documents 180 days after a decision.
- `retry-moderation-enforcement`: finishes stopping sales after a reject.

**What can go wrong**

| # | What happens | Sev | How you notice | Fix |
| --- | --- | --- | --- | --- |
| 1 | An expert asks "why can't anyone book me?" | P3 | Ticket | They're not verified yet; review them. |
| 2 | An upload is refused (too big, wrong type, too many unlinked files). Limits: 10 MB a file, 40 MB lifetime. | P3 | Ticket | Re-upload as PDF or image; remove old files. |
| 3 | A document won't open in review | P3 | — | The viewing link lasts 60 seconds; reopen it. Documents are deleted 180 days after a decision, by design. |
| 4 | "Needs info" auto-rejected at day 14 | P3 | Expert ticket | The expert resubmits; unflagged documents carry over. |
| 5 | An organisation's invited experts are stuck "Waiting for verification" | P2 | Org ticket | Prioritise them in the queue. |
| 6 | Onboarding finished but no verification request was filed | P2 | Expert stuck on "Pending" | The expert submits from Settings → Verification. |
| 7 | After a reject, not all unpaid sales were stopped | P1 | Sentry `REJECT_SALES_UNSETTLED` | The `retry-moderation-enforcement` job re-runs it, **only while jobs run**; pre-launch, run it by hand. |
| 8 | A learner's payment lands after a reject closed the order | **P0** (money) | Stuck work "captures no booking can take" | It should auto-refund; confirm the refund landed, or refund by hand. |

---

### B. Catalogue & booking

#### 4. Profiles, Explore, plans & availability

**In plain words.**

- **What experts publish:** 1:1 consultations, multi-week **plans**, trials, webinars and classes.
- **Draft vs published:** a plan is either Draft or Published.
- **What Explore shows:** only verified experts' published plans.
- **Hours:** experts set either weekly hours (in their own time zone) or date-specific hours. Each window is 30 minutes to 12 hours, with no overlaps and no past dates.

**Where.** There is no back-office editor; **experts manage their own catalogue**. You read it through User 360 and Trace. An expert can pause new requests ("not accepting bookings").

**Routine.** Weekly: check new experts have hours and at least one published plan. Monthly: browse Explore as a learner would.

**What can go wrong** (almost everything here is P3: explain the rule)

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | "My plan doesn't show" | P3 | It's a draft, the expert is unverified, it's archived or org-only, or the 60-second cache hasn't refreshed. Check in Trace. |
| 2 | Saving hours refused ("availability changed") | P3 | Another tab saved first; reload and redo. |
| 3 | Switching between weekly and date-specific hours is blocked | P3 | Live bookings depend on the current hours; move or cancel them first. |
| 4 | The expert shrank their hours and existing bookings are now outside them | P2 | Bookings keep their times (the expert was warned). The expert reschedules if needed. Auto-moving is not built. |
| 5 | A plan can't be published ("not feasible") | P3 | The hours can't fit the weekly sessions; add hours or change the cadence. |
| 6 | "Fully booked" or "not placeable" | P3 | Client cap reached or week full; the expert raises the cap or adds hours. |
| 7 | An expert in Nepal (UTC+5:45) can't save weekly hours | P3 | Use date-specific hours. |
| 8 | An old plan is priced below today's price floor | P2 | Fix or archive it before launch (the go-live checklist has a query). |

---

#### 5. Booking (1:1, trials, classes, webinars, plans)

**In plain words.** A learner either:

- **pays straight away:** the time is held for **30 minutes** while they pay; or
- **sends a request:**
  - the expert's time is held for 48 hours (30 days for a plan);
  - a learner may have at most 3 open requests;
  - the expert approves and picks times;
  - the learner pays through a **pay link** valid 24 hours, which closes 15 minutes before the first session.

Webinar and class seats are held for 12 minutes plus 3 minutes of grace. Only a confirmed payment from Razorpay confirms a booking.

**Rules:**

- Book at least 15 minutes ahead.
- 1:1s can be booked at most 90 days ahead.
- An unverified expert can never be booked.

**Where.** **Appointments** (Staff and Admin):

- **Reschedule** (needs step-up).
- **Cancel booking** (platform cancel): shows the refund quote first. Staff are capped at ₹5,000 per payment and ₹50,000 a day.
- **Allow back** (a removed attendee).
- **Issue refund** (Admin).
- **Run the 48-hour sweep for this plan** (Admin).

Also **Stuck work** (Admin) and **Trace**.

**Routine.**

- Daily: the needs-decision card, plus these Stuck work queues:
  - "Refunds the bookings owe"
  - "Captures no booking can take"
  - "Fully refunded, booking still live"
  - "Gateway webhooks not processed"
- Weekly: expert strikes; requests close to expiry.
- Monthly: run the 15-minute smoke test in `docs/booking/15-checklist.md` on a preview.

**Robots.**

- `abandoned-payments`
- `tentative-occurrences`
- `expire-stale-requests`
- `expire-unpaid-trials`
- `appointment-reminders`
- `reconcile-payment-status`
- `reconcile-refunds`
- `retry-auto-refunds`

**What can go wrong**

| # | What happens | Sev | How you notice | Fix |
| --- | --- | --- | --- | --- |
| 1 | "Slot already booked" at checkout | P3 | Ticket | Someone else holds it; pick another time or tap "Notify me". |
| 2 | A request is refused (too soon, too far ahead, outside hours, 3 requests already open) | P3 | Ticket | Explain the rule. |
| 3 | The learner didn't pay the pay link, so the request expired | P3 | Ticket | Nothing was charged; "Request again". |
| 4 | The expert sees "Already allocated" | P3 | Ticket | It was done in another tab. |
| 5 | Holds and expiries pile up because **jobs are paused** | P2 now, **P1 after launch** | Stuck work grows; nobody notified | System Jobs → Run now; resume the fleet at launch. |
| 6 | A capture arrived after the hold expired | P1 | Stuck work "Automatic refunds that gave up" | The system refunds in full automatically; confirm it landed. |
| 7 | **Payment captured, booking not confirmed** (lost webhook) | **P0** | Ticket; Stuck work "Gateway webhooks not processed" | Run `reconcile-payment-status`; if still stuck, Admin uses **Recover** or refunds. `docs/finance/70-operations/05-money-runbooks.md` §1. |
| 8 | A cancel is refused because a chargeback is open | P2 | 409 "dispute active" | Handle it under Disputes (Admin). |
| 9 | **A paid trial can't be cancelled by ops** | P2 | Ticket | **Not built:** only the learner or expert can cancel it. Ask one of them, or refund through Admin. |
| 10 | Two bookings for the same time (the database blocks it; the loser is refunded) | P0 (rare) | Stuck work refund queues | Confirm the auto-refund landed. |

---

#### 6. Rescheduling, cancellations & session outcomes

**In plain words.**

- **Rescheduling:** either side can propose new times (24 hours' notice).
  - A learner may move each session twice; an expert may reschedule a booking twice.
  - Unanswered proposals expire and the original time returns.
- **No cancelling** from 15 minutes before a session until it ends.
- **Outcomes:** after every session the platform reads Stream's attendance record (at least 6 hours after it ends) and gives a verdict:
  - **Held**
  - **Learner absent** (learner forfeits)
  - **Host absent / cut short** (make-up within 14 days, or refund)
  - **Platform outage**
  - **Nobody joined / inconclusive** (a human decides)
- **The 48-hour report window:** a negative verdict only becomes final after 48 hours, and only with strong evidence and no dispute. The parties are notified and can report.

**Where.**

- **Appointments → "Sessions that need a decision"** (Staff and Admin):
  - **Set outcome**
  - **Confirm** (finalises the current verdict)
  - **Re-read attendance from Stream** (possible until day 80)

  Confirming a host no-show on a consultation cancels the booking, refunds in full and gives the expert a strike. Check with engineering whether the staff refund cap applies on this path; until then, have staff escalate high-value ones.
- **Class-series panel:**
  - Staff: *Cancel for host* (one session), *Grant a make-up*, *Add note*.
  - Admin: *Cancel whole series*, *Settle now*, *Skip make-up*.
- **Money → Incidents:** Staff read; Admin declares a platform outage.

**Routine.**

- **Daily:** clear the needs-decision card. Past 72 hours it is a standing finding; past 7 days it raises an alert and the expert's pay waits.
- **Weekly:** strikes and reliability flags.
- **Monthly:** incident settlements.

**Robots.**

- `auto-complete-appointments`: the outcome sweep and the 48-hour close.
- `detect-consultant-no-shows`
- `reschedule-proposals`
- `settle-cancelled-sessions`
- `settle-platform-incidents`
- `release-earnings`

**What can go wrong**

| # | What happens | Sev | How you notice | Fix |
| --- | --- | --- | --- | --- |
| 1 | A session still says "scheduled" hours after it ended | P3 | — | Normal: there's a 6-hour wait for Stream. After 72 hours it parks for a human. |
| 2 | "Nobody joined" on a paid session | P2 | Needs-decision card | Talk to both sides, then **Set outcome**. |
| 3 | A learner disputes a no-show ("I was there!") | P1 (the expert's pay is held) | Case; "disputed" badge | **Re-read attendance**, then Set outcome or Confirm. |
| 4 | The expert never showed up | P1 | Detector proposes it | The refund and strike happen at the 48-hour close, or at once if the learner agrees or ops Confirm. |
| 5 | A host cancels one class session | P2 | Class panel | Staff grant a make-up; otherwise the refund follows after 14 days (Admin can **Settle now**). |
| 6 | A reschedule proposal expired, but the original time was taken meanwhile | P2 | Run report | The sessions stay released for the expert to re-place; a parked consultation auto-cancels with a refund. |
| 7 | A cancel is refused ("session in progress / already delivered") | P3 | 409 | By design; the outcome sweep settles it. |
| 8 | Stream rate-limits us, so outcomes stall | P2 | Job report | It retries next run. |
| 9 | **A platform-wide video outage** | **P0** | Many tickets; uptime alert | Admin **declares the incident window** (max 24 hours) on Money → Incidents; remedies run automatically. `docs/finance/70-operations/02-admin-money-doors.md` §Platform incidents. |

**Not built:** a free rebook after a void (a refund is the only remedy), re-running a voided webinar, and removing a strike.

---

#### 7. Time zones & calendars

**In plain words.**

- Weekly hours are stored as local clock time plus the expert's time zone, so they follow daylight saving automatically. India has no daylight saving.
- Calendars show the viewer's profile time zone, with a switch to the device's zone.
- Attendees get a Google Calendar link and an `.ics` file. There is no two-way sync with outside calendars.

**Where.** Nothing in the back office.

**Routine.** March and November: warn non-India experts with early or late hours.

**What can go wrong** (all P3)

| # | What happens | Fix |
| --- | --- | --- |
| 1 | An expert changed their profile time zone but not their hours | They must accept "Convert my weekly hours?". |
| 2 | A learner sees a time "off by an hour" | Their profile zone and device zone differ; use the zone switch. |
| 3 | An old browser tab saves hours in the old zone | It is refused; reload. |
| 4 | The `.ics` link says "not found" | The seat is unpaid or refunded, or the link is bad. Every refusal looks the same, on purpose. |
| 5 | A class falls in the missing hour on spring-forward night | It moves to 03:30 by design. |
| 6 | Daily limits look wrong near midnight IST | This was fixed historically; if it returns, escalate to engineering. |

---

### C. Money

**Money rules for everyone:**

- Money moves only through back-office **doors**. A door needs:
  - the right permission;
  - a reason (5–1,000 characters);
  - usually a fresh sign-in (step-up).

  It writes an audit row.
- With two or more admins, a door moving **more than ₹25,000** becomes a proposal another admin must approve within 24 hours. With one admin, it acts at once (with extra fresh-session and audit checks).
- Money pages live at `/dashboard/<tree>/money/<section>`:
  - Staff see Payments, Refunds, Disputes, Payouts, Incidents, Support spend and Audit log.
  - Org payouts, Earnings, Reconcile and Approvals are Admin only.
- **Never edit a money row by hand.**

#### 8. Checkout & payment capture

**In plain words.**

1. The buyer picks a slot and it is held.
2. The platform creates a Razorpay order; the payment stays "pending" for up to 30 minutes.
3. When Razorpay confirms the money was captured, the booking is confirmed. The confirmation can arrive three ways: a message from Razorpay (a "webhook"), the buyer's browser, or a sweep that asks Razorpay.
4. If the slot was lost in the meantime, the money is refunded automatically.

**Where.**

- **Payments** and **Trace:** Staff and Admin can read.
- **Recover:** builds the booking for a paid order that has none. Admin only.
- **Stuck work:** Admin; refund parked captures.

**Routine.** Daily: Stuck work; the digest's "last Razorpay webhook" time. Weekly: no "webhooks stuck" alert open.

**Robots.**

- `reconcile-payment-status`
- `cleanup-abandoned-payments`
- `reconcile-orphaned-confirmations`
- `reconcile-orphaned-payments`
- `alert-orphaned-payments`
- `sweep-stuck-webhook-events`
- `retry-auto-refunds`

**What can go wrong**

| # | What happens | Sev | How you notice | Fix |
| --- | --- | --- | --- | --- |
| 1 | The buyer abandons checkout | P3 | Nothing needed | The pending payment expires; any discount use or credit is returned. |
| 2 | "Still confirming…" shown to the buyer | P3 | Ticket | The webhook or sweep confirms it shortly. |
| 3 | The buyer paid, but the webhook was late or lost, so there is no booking yet | P1 | Ticket; orphan-payment alert | Wait 15–30 minutes for the healers, or run `reconcile-payment-status`. Money runbooks §1. |
| 4 | The capture came after the slot was taken: auto-refund | P2 | Stuck work | `retry-auto-refunds`; if marked "stuck", Admin uses **Issue refund**. Money runbooks §3. |
| 5 | The payment's details failed validation: money in, no booking | P1 | Orphan alert | Admin **Recover** (refused if the money already went back). `docs/finance/70-operations/04-webhook-recovery.md` Step 3.3. |
| 6 | More money was captured than the order amount | P1 | System event | Refund the surplus by hand. |
| 7 | A payment is older than 7 days with no booking | P1 | "orphan-escrow" warning | Recover or refund. |
| 8 | **Webhook signature failing** (e.g. after a secret rotation) | **P0** if over 24 hours (Razorpay stops retrying) | Repeated "invalid signature" | Fix the secret; never weaken the check. `04-webhook-recovery.md` Step 3.5. |
| 9 | **A wrong `PLATFORM_GSTIN` value makes every checkout refuse** | **P0** | All checkouts fail | Correct the value (don't just delete it) and redeploy. `docs/finance/60-tax/05-gst-registration-and-tax-regime.md` §5. |
| 10 | **The database is down**; Razorpay retries for 24 hours | **P0** | Uptime alert | Restore the database; the sweeps catch up. |

---

#### 9. Pricing, discount codes & platform fee

**In plain words.** The price is built in a fixed order:

1. The list price.
2. At most one discount (a code **or** the welcome discount).
3. GST: 0% while unregistered, 18% once registered.
4. Referral credits.

The platform's fee comes from the latest approved **fee schedule**, or **20% if none is approved**. Discounts are paid for by the platform, never the expert, and are capped so the platform never pays more than its fee minus gateway costs.

**Where.**

- **Platform fees:** propose and approve a schedule. Admin only. A different admin approves.
- **Referral credits:** Staff read; Admin grants or reverses.
- **Trial price floor:** Admin, API only (no page).
- **Discount codes have no page at all.** They are created or turned off only through owner-approved database changes.

**Routine.** Monthly: active codes and referral budget. Quarterly: the fee schedule and floors.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | A code is refused (used up, not applicable, welcome discount in use) | P3 | Explain. Another buyer's pending order holds one use until it expires. |
| 2 | An expert can't save a plan (below the price floor) | P3 | Explain the floor. |
| 3 | A code was used on a digital product or replay | P3 | Not supported; explain. |
| 4 | The displayed price differs from the charged price right after GST registration | P3 | Public pages refresh within an hour. |
| 5 | An old plan is priced below today's floor | P2 | Fix or archive it before launch. |
| 6 | **No fee schedule is approved, so 20% is silently charged** | P1 before launch | Approve a schedule (go-live step 3). |
| 7 | **The seed (test) discount codes are still active at launch** | **P0** | Turn them off through owner-approved SQL; never delete them. Go-live step 3. |

**Not built:** expert-funded coupons, per-buyer limits, early-bird pricing, and the "30-day prior price" history (required by law from 1 January 2027).

---

#### 10. Ledger, earnings & reconciliation

**In plain words.**

- **The ledger.** Every rupee that moves is written as a balanced, permanent entry: the books.
- **Earnings holds.** An expert's earnings start **pending** and wait out a hold before they are ready to pay:
  - 48 hours for a consultation or webinar;
  - 24 hours for a class;
  - 7 days for a subscription;
  - plus 3 days for new experts.
- **Reconcilers** check the platform's running totals against the books, and against Razorpay's settlements.

**Where.**

- **Money → Earnings:** hold or release. Admin.
- **Money → Reconcile:** four checks (ledgers, refunds, payment status, earnings). Admin.
- Wallet unfreeze and adjustments: Admin.
- Support-case holds: Staff and Admin.

**Routine.**

- Daily: the latest ledger check is "ok"; settlements posted.
- Weekly: earnings held over 7 days.
- Monthly: owner compares clearing balances with Razorpay settlements.

**Robots.**

- `reconcile-ledgers` (hourly, read-only)
- `reconcile-gateway-settlements` (daily)
- `sync-payment-earnings`
- `release-earnings`
- `wallet-low-balance`

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | An expert's earning won't release. Possible holds: dispute, operator, support case, overage, moderation, or an owed refund. | P2 | Release by reason on Earnings. Money runbooks §5. |
| 2 | A captured payment has no earnings row | P2 | Run the **earnings** reconcile. |
| 3 | Earnings are held although the refund already went out | P2 | **Issue refund** clears the marker and moves no money. |
| 4 | The ledger audit is stuck "running" | P3 | Press "Continue audit". |
| 5 | Settlement lines don't add up | P2 | `docs/finance/20-ledger/05-gateway-clearing-and-settlement.md`. |
| 6 | **Ledger drift:** the running totals disagree with the books | P1 | Engineer finds the cause, then the owner posts one correcting entry. `docs/finance/70-operations/06-ledger-drift-runbook.md`. |
| 7 | **Wallet balance drift** freezes an organisation's wallet | P1 | Correct the entry, then **Unfreeze**. Same runbook. |
| 8 | **A "books don't hang together" finding** (earnings with no booking, a completed payout with no ledger entry) | P0/P1 | Escalate to engineering at once. |

---

#### 11. Refunds & chargebacks (disputes)

**In plain words.**

- **Refunds.** Every refund goes through one of three front doors: one booking, a whole event, or one removed seat. The system records the refund first, then asks Razorpay, then reverses the earnings, the books and the GST (a credit note).
- **Chargebacks.** A **dispute** is a chargeback started by the buyer's bank. It is not a complaint.
  - While it is open, the expert's earnings are held.
  - The verdict either releases them or reverses the sale.

**Where.**

- **Money → Refunds:** Staff read. Admin: **Issue refund**, ladder override, return session credits, parked-capture refund.
- **Staff refunds** go only through a support-case remedy or a platform cancel, within ₹5,000 per payment and ₹50,000 a day. Above that they see "admin required" or "daily limit".
- **Disputes:**
  - Staff read.
  - Admin uploads evidence (JPG, PNG or PDF up to 4 MB), submits, assigns, and **records the amount the bank took**.

**Routine.**

- **Daily:**
  - every open dispute has evidence well before its deadline (alerts at 72 h and 24 h);
  - clear "refunds for a human";
  - check refunds pending over 1 hour and "auto-refund stuck" markers.
- **Weekly:** the Support spend tab.
- **Yearly:** the 30 November credit-note cutoff.

**Robots.**

- `reconcile-refunds` (also discovers refunds made in the Razorpay dashboard)
- `retry-auto-refunds`
- `reconcile-disputes`
- `support-sla-sweep` (dispute deadline alerts)
- `settle-cancelled-sessions`
- `settle-platform-incidents`

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | A refund is pending over an hour | P2 | `reconcile-refunds` settles it. Money runbooks §3. |
| 2 | An intern's refund is blocked ("admin required", "daily limit", "refund in progress" for 2 minutes) | P2 | The intern escalates to the Admin. |
| 3 | A refund over ₹25,000 is waiting for a second admin | P2 | Approve within 24 hours (multi-admin only). |
| 4 | A refund was done in the Razorpay dashboard, but the booking is still live | P2 | Platform-cancel the booking; for event seats, ask the host to remove the attendee. **Never refund from the Razorpay dashboard.** |
| 5 | An owed refund failed 3 times (pages about 5 hours after the first attempt) | P1 | **Issue refund** settles it. |
| 6 | Razorpay says "payment not found" | P1 | Wrong account (test vs live keys). Refund in the account that captured it; do **not** use Issue refund. |
| 7 | A lost dispute with no figure for what the bank took: the booking stays frozen | P1 | **Record the amount taken**. `docs/finance/30-refunds-disputes/02-*.md` §5. |
| 8 | A platform outage voided sessions | P1 | Declare the incident (Admin). |
| 9 | **A dispute deadline is near or past** | **P0** | Upload evidence and submit **now**. |
| 10 | A credit note is refused (already fully credited) | P3 | Accountant review. |

---

#### 12. Payouts & TDS

**In plain words.**

- **Batching:** every **Monday** the system batches each expert's ready earnings into a payout.
- **Approval:**
  - Payouts under ₹5,000 approve themselves; larger ones wait for you.
  - Organisation payouts need extra approval above ₹50,000, or within 7 days of a bank-account change.
- **Sending:** money is sent through RazorpayX **only when live payouts are switched on** (`ENABLE_LIVE_PAYOUTS`).
- **Tax withheld (TDS, section 194-O):**
  - 0.1% with a PAN, 5% without;
  - individuals with a PAN are exempt up to ₹5 lakh of sales a year.

**Where.**

- **Money → Payouts:** Staff read. Admin creates batches, approves or rejects, processes now, and resolves parked payouts.
- **Org payouts:** Admin.
- **TDS page and quarterly CSV:** Admin only.

**Routine.**

- **Monday:** approve payouts.
- **Daily:** the MSME digest at 09:15 IST.
- **By the 7th:** deposit TDS.
- **Quarterly (the 5th):** TDS CSV to the accountant.
- **Yearly:** TDS certificates (accountant).

**Robots.**

- `create-payout-batch`
- `process-payouts`
- `handle-stuck-payouts`
- `reconcile-payout-status`
- `msme-payment-alerts`
- `tds-return-draft`

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | A payout stays "approved" and never sends | P3 pre-launch | By design while live payouts are off. |
| 2 | An expert isn't eligible: no bank account, unverified, 48-hour cooling-off after an account change, frozen, below the ₹250 minimum, or a clawback pause | P2 | Explain; they fix the account. `docs/finance/40-payouts/03-*.md` "Who is eligible". |
| 3 | A payout is "processing" for over a day | P2 | **Don't retry by hand**; the reconcilers resolve it. |
| 4 | A payout failed | P2 | The money returns to "ready" for next week; the expert fixes their bank details. |
| 5 | A payout is parked for reconciliation | P1 | Resolve as paid or not paid **only with proof**. There is no page yet; it's API only. |
| 6 | The bank returned a completed payout; the account is frozen | P1 | Unfreeze after the expert fixes the account. |
| 7 | An MSME payment deadline is at risk | P1 (legal/tax) | Pay before the "must pay by" date. |
| 8 | Wrong TDS (no PAN, or the wrong engine setting) | P1 (legal) | Check the no-PAN lines before filing. |
| 9 | **The static IP proxy for RazorpayX is not configured** | **P0** at launch | Go-live step 10. |
| 10 | **RazorpayX account or keys changed while payouts were in flight** | **P0** | Those payouts are stranded. Never change keys with payouts in flight (go-live Gate 3). |

---

#### 13. GST invoices & tax documents

**In plain words.**

- **Today the platform is not GST-registered:** no GST is charged, buyers get receipts, and organisation invoicing is refused.
- **The ₹15 lakh alarm:** the daily digest warns at ₹15 lakh of turnover.
- **Registration:** you must register within 30 days of crossing **₹20 lakh**, then set the GSTIN in the hosting settings.
- **After that:** checkout charges 18% GST, each payment gets a tax invoice, each refund a credit note, and a monthly register goes to your accountant.

**Where.** **Invoices** (Staff read; Admin raises, issues, voids, and records bank transfers for organisations). **System Jobs** to run `heal-consumer-invoices` after registration.

**Routine.** Monthly: the register on the 2nd; GSTR-1 by the 11th (accountant); GSTR-3B (accountant). Yearly: annual returns; the 30 November credit-note cutoff.

**Robots.**

- `heal-consumer-invoices`
- `gst-outward-register-export`
- `irp-uploader` (e-invoicing; needs credentials)
- `generate-subscription-invoices`
- `settle-invoice-accruals`
- `dunning`
- `ops-digest` (turnover alarm)

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | The GST jobs "skip" every day while unregistered | P3 | Expected. **Never** set a placeholder GSTIN. |
| 2 | A registered payment is missing its invoice | P2 | `heal-consumer-invoices` (covers 90 days). |
| 3 | The register export failed | P2 | Re-run it; invoice numbers stay gap-free. |
| 4 | An e-invoice wasn't registered | P2 | Check the ClearTax credentials. |
| 5 | **The turnover alarm fires** | P1 (legal) | Apply for GST (about 7 working days), set the GSTIN, run the checks. `docs/finance/60-tax/05-gst-registration-and-tax-regime.md` §4–5. |
| 6 | After the live keys, a "standing config skip" turns the health probe red | P1 | Set the missing setting. |
| 7 | **A malformed GSTIN breaks all checkout** | **P0** | Correct it immediately. |

---

#### 14. Digital products

**In plain words.**

- **Uploads:** experts upload files, up to 250 MB or 2 GB for video. Allowed types are PDF, office documents, ZIP, images, audio and MP4.
- **The check:** each file gets a structural check. **There is no antivirus scan.**
- **Delivery:** buyers pay and get signed download or play links.
- **Refunds:** allowed until the buyer's first play or download; after that only for a defective file.

**Where.** **Products** (Staff and Admin): list, filter reported, view file versions, **Take down**. Refunds through Admin, or through support within the staff limits. The payment page shows how many times a file link was issued.

**Routine.** Daily: reported products. Weekly: the storage sweep shows no failures.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | An upload is rejected (e.g. HEVC video, an Office macro inside a ZIP) | P3 | Re-export as H.264 MP4 or a clean file. |
| 2 | An upload is stuck | P3 | `docs/storage/03-file-runbooks.md` "upload is stuck". |
| 3 | A buyer asks for a refund after downloading | P3 | Decide using the "link issued N times" evidence. |
| 4 | A buyer can't play or download | P2 | Same runbook, "A buyer cannot play a video". |
| 5 | Paid, but the purchase is still pending | P1 | Run `reconcile-standalone-purchases`. |
| 6 | Harmful or infringing content | P1 (legal) | **Take down**. Buyers lose access but keep the purchase record. |
| 7 | **The storage bucket is not configured: every upload and download fails** | **P0** for products | Deployment fix (owner or engineer). |

---

### D. B2B & teams

#### 15. Organisations (enterprise)

**In plain words.** Companies and institutes can sponsor learning for their members. They pay in one of four ways:

- a prepaid **wallet**;
- a monthly **invoice**, with reminders when overdue (called "dunning");
- **licences** (seats or a credit pool tied to a "program");
- or the member pays personally.

Organisations can turn on company sign-in (SSO) after proving they own their email domain. They can also host their own experts and get paid out in batches.

**Where.** **Organizations** (Admin):

- lifecycle: Verify, Reject (with "what the owner needs to fix"), Suspend, Deactivate, Reactivate;
- the billing card, with wallet freeze and unfreeze;
- SSO approval and enforcement;
- invoices: issue, void, record payment;
- settle overage.

Elsewhere:

- **Invoices:** Staff read.
- **Money → Org payouts:** Admin approves, holds and releases.
- **Leads:** the Admin's sales pipeline (New → Contacted → Qualified → Won/Lost; each move needs a reason).

**Routine.**

- Daily:
  - org verifications and new leads;
  - "overdue invoice notices not sent" in Needs attention;
  - org payouts in trouble.
- Weekly: held org payouts; low-wallet notices.
- Monthly (1st): one invoice per invoiced org; purchase-order coverage.

**Robots.**

- `settle-invoice-accruals`
- `generate-subscription-invoices`
- `dunning`
- `reconcile-org-invoice-payments`
- `wallet-low-balance`
- `advance-program-cycles`
- `auto-renew-contracts`
- `expire-contracts`
- `timeout-member-overages`
- the payout jobs
- `wind-down-deactivated-orgs`

**What can go wrong**

| # | What happens | Sev | How you notice | Fix |
| --- | --- | --- | --- | --- |
| 1 | A member's booking is refused: no program assignment, wallet too low, or the cycle cap is used up | P1 | Member ticket | These refusals are deliberate. The org tops up its wallet or fixes the program. Money runbooks §8 if a program didn't roll over. |
| 2 | A new org is set up wrongly (wrong payment terms, unverified domain) | P2 | Review | Enterprise runbooks §Onboarding a new enterprise org. Default terms are NET-60 (max 180 days); the domain must be verified (DNS TXT record) before enforcing SSO. |
| 3 | A member overage is stuck pending | P2 | Ticket | Money runbooks §6. |
| 4 | An overage was invoiced, then the booking was reversed | P2 | Warning | Issue a credit note by hand. The code does not. |
| 5 | An invoice wasn't generated, or reminders misfired | P1 | Needs attention | Money runbooks §7. Note: auto-suspending an org for non-payment is **off** by default. |
| 6 | SSO sign-in fails | P1 | Org ticket | `docs/authentication/sso.md` §6. |
| 7 | **An org paid a wallet top-up but the balance didn't rise** | **P0** | Org complaint | Money runbooks §2. |
| 8 | **An org payout is stuck or failed** | **P0** | Needs attention | Money runbooks §4; Org payouts tab. |

**Not built:** automatic wallet top-up from a mandate, and splitting a payment between the org and the member at checkout.

---

#### 16. Collaborators / co-presenters

**In plain words.**

- A webinar or class can have a co-presenter plus up to two crew, so at most 3 collaborators.
- Each collaborator gets a share of every seat sold. The total is capped at 90%.
- The host invites and the collaborator accepts. Invites lapse after 14 days.
- Removing someone takes away their chat and video access.

**Where.** **Collaborations:** a read-only list (Staff and Admin). Hosts manage the team themselves.

**Routine.** Daily: the digest's "access revocations still owed" line. If it persists more than a day, Stream is refusing the removal.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | Accept refused ("conflict") | P3 | Retry. |
| 2 | An invite expired unexpectedly | P3 | The 14-day clock restarts whenever the terms change. |
| 3 | Learners missed the "co-presenter changed" email | P3 | The bell notice is guaranteed; the email is best-effort. |
| 4 | Accepted, but they can't get into chat or video | P2 | Access heals on their next visit. |
| 5 | A removed collaborator can still see the chat inside Stream | P2 | Every platform gate already refuses them; `retry-moderation-enforcement` finishes the removal. |
| 6 | A collaborator's earnings are missing for a sale | P1 | Run `sync-payment-earnings`. `docs/collaborators/03-revenue-sharing.md`. |

---

### E. Live experience

#### 17. Chat

**In plain words.**

- Each booking gets a chat channel, hosted by Stream.
- Learners cannot message each other directly; this is blocked on purpose.
- Support can read a booking's chat for 24 hours, audited and with a reason, or join visibly as **"Familiarise Support"** for 24, 72 or 168 hours.

**Where.** From a **support case** page (Staff and Admin). This needs a human case linked to the booking, a reason, and a fresh sign-in.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | "Chat connection failed" or "token expired" | P2 | Refresh. `docs/stream/troubleshooting.md` §Connection / §Token issues. |
| 2 | A cancelled or banned user is still in a channel | P2 | The retry ladder (1 minute to 8 hours) removes them. Watch the digest. |
| 3 | The Support seat is stuck in a chat after the case resolved | P2 | `docs/support/12-runbooks.md` §Intervention seat stuck. |
| 4 | Stream settings drifted (e.g. no unread-message digest) | P3 | The owner runs the Stream "ensure" script. `docs/stream/02-setup-configuration.md`. |
| 5 | Stream quota is hit, because **dev, previews and production share one Stream app** | P1 | Keep QA calls short. Splitting the Stream app is a go-live step. |

#### 18. Video meetings & attendance

**In plain words.**

- Each booking has a video room. Hosts can add 15 minutes to a running session.
- After the session, Stream's attendance record decides the outcome (see subsystem 6).
- Video quality settings are a cost lever.

**Where.**

- **Video config:** call, screen-share and recording quality (Staff and Admin).
- **Appointments:** Session outcomes card, Re-read attendance.
- **Money → Incidents:** declaring an incident is Admin only.

**Routine.** Daily: sessions parked as unverified; the daily Stream-drift message. Weekly: Stream minutes and active users against the plan.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | "Can't join" or "Call not found" | P1 | `docs/stream/troubleshooting.md` §Meeting issues. |
| 2 | Missing webhooks make the dashboard lag, or rooms don't end | P2 | The sweeper and `reconcile-orphaned-sessions` fix it. |
| 3 | An outcome is stuck at "unverified", or the verdict looks wrong | P1 (money) | **Re-read attendance**, then decide. |
| 4 | Stream is slow or down at join time ("video provider unavailable") | P1 → **P0** if widespread | The user retries; if sessions were lost, **declare an incident**. |
| 5 | The video quota tips into the next price tier (about $399–499 a month) | P2 (cost) | Watch usage weekly; lower the video config quality. |

#### 19. Recordings & file storage

**In plain words.**

- Hosts can record sessions. This needs consent, and in a 1:1 the learner can decline.
- Stream keeps a recording for **14 days**. The platform copies it to its own storage (R2) within that time.
- Hosts can also upload an MP4 (up to 5 per session).
- **When recordings are deleted automatically:**
  - 1:1 or trial: 90 days.
  - Subscription: 90 days after it ends.
  - Webinar or class: 365 days.
  - An organisation can choose shorter.
- Erasing an account erases its files.

**Where.** **Recordings:**

- Staff and Admin see metadata.
- **Only the Admin can play** a recording, and every view is logged.
- `?attention=1` shows failing copies.
- The "Refused pages" panel deletes orphans (Admin).

**Routine.** Daily: the attention filter, i.e. copies failing, a Stream copy expiring within 3 days, or 10 of 12 copy attempts used. Weekly: the refused-pages panel.

**Robots.**

- `transfer-recordings`
- `expire-recordings`
- `reconcile-orphaned-recordings`
- `reconcile-document-storage`
- `reconcile-digital-product-storage`

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | "My replay is missing" | P2 | Check the metadata on Recordings. `docs/stream/19-recordings-lifecycle-and-access.md`. |
| 2 | A host's upload is stuck | P2 | `docs/storage/03-file-runbooks.md` §upload is stuck. |
| 3 | The sweep reports a refused page (possible orphans) | P3 | Same runbook. |
| 4 | **The copy to R2 keeps failing; the recording is lost when Stream's 14 days run out** | P1 | Run `transfer-recordings` (pre-launch, by hand). Otherwise ask the host to upload. |
| 5 | **An erasure reports files "not confirmed deleted"** | **P0** (legal) | Re-run the erasure; it is safe to repeat. Same runbook. |

**Owner-only step:** set up the storage bucket's CORS rule for every site address.

---

### F. Communication & community

#### 20. Notifications & email

**In plain words.**

- Every in-app bell (sent through Novu) and every email (sent through Resend) is first written into a waiting list in the database (the "outbox"), then delivered.
- If delivery fails it is retried. If it keeps failing it is **"dead-lettered"** for a human.
- **Pre-launch, mail to outside addresses is held** (`held:pre-launch`).

**Where.**

- **Compliance → Failed emails:** Replay. Admin only.
- **Home → Needs attention:** "emails or bells overdue or dead-lettered".

**Routine.**

- Daily: the dead-letter count. Replay or close each one.
- Weekly: Resend and Novu usage.
- At launch: `EMAIL_DELIVERY_MODE=live` on both hosts, a Novu production sync, and an outbox recount.

**Robots.**

- `retry-failed-emails` (every 15 minutes)
- `drain-notification-outbox` (every 10 minutes)
- `novu-step-failure-probe` (every 2 hours)

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | "I unsubscribed but still get receipts" | P3 | Expected: required notices ignore the marketing switch. |
| 2 | Bells are missing because a Novu workflow isn't synced | P2 | Run the Novu sync. |
| 3 | A step failed inside Novu after Novu accepted it | P2 | Recoverable only within 24 hours. |
| 4 | The Novu monthly quota is used up (10k runs, dev and prod together) | P2 | Upgrade at about 60%; keep dev testing small. |
| 5 | **The Resend daily cap (100 on Free) is hit, so mail stops** | P1 | Upgrade to Pro (about $20 a month for 50k). The relay retries. |
| 6 | Dead letters from a bad key, an unverified domain, or a template error | P1 | Fix the cause, then Replay. |
| 7 | A required notice failed to render | P1 | It **can't** be replayed; engineering fixes the template. |
| 8 | **After launch, customers get no email at all because live mode was never switched on** | **P0** | Set `EMAIL_DELIVERY_MODE=live`, then replay. `docs/email/README.md` §5. |

Note: the Sentry quota alerts are also sent by email. If Resend is capped, **that alarm goes silent too**.

#### 21. Growth: newsletter, announcements, waitlist, referrals

**In plain words.**

- **Newsletter:** a double opt-in email list tied to marketing consent.
- **Announcements:** in-app bells only, never email.
- **Waitlist ("Notify me"):** when a seat frees up, **everyone waiting is told at once** and the first to pay wins. "Backup interest" does the same for 1:1 slots.
- **Referrals:**
  - up to ₹300 of platform credit;
  - it unlocks only after the friend's paid session happens;
  - suspicious referrals are held for review;
  - a chargeback voids unspent credit.
  - **The referral budget is zero until you set it, so the programme is off.**

**Where.**

- **Newsletter:** Staff triage the list; **Admin sends**. Modes are preview, test, warm-up and all. There is a 2,000-recipient cap per send.
- **Announcements:** Admin.
- **Referral credits:** Staff read; Admin releases or voids held referrals and sets the budget.

**Routine.** Weekly: held referrals. Before every send: preview, then test, then warm-up. Monthly: referral budget vs spend.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | A referral is held for "same IP / same device" | P3 | Release or void. |
| 2 | A waiter wasn't notified (the event wasn't on sale, or no seat was really free) | P3 | Explain. Caps: 5 open per learner, 200 per event, 12 hours between notices. |
| 3 | A broadcast is refused as "audience too large" (over 2,000) | P2 | Narrow the segment or use warm-up. |
| 4 | A chargeback on a referred payment | P2 | Unspent credit is voided automatically. |
| 5 | An announcement uses up the Novu quota | P2 | Keep audiences under 2,000. |
| 6 | A broadcast goes over Resend's 100 a day | P1 | A paid Resend plan is needed **before** any real broadcast. |
| 7 | Newsletter pages fail because the owner's table-rename step wasn't run | P1 | Owner runs the rename. `docs/growth/05-roadmap.md`. |

#### 22. Reviews & feedback

**In plain words.**

- **Public reviews:** learners leave one public review per relationship. It can be anonymous, and the expert can reply.
- **Private ratings:** learners also give a private rating per call.
- **The Feedback page** in the back office is something else: general **product feedback** about Familiarise itself.

**Where.**

- **Feedback:** triage it (Staff and Admin).
- **Moderation** for review reports:
  - Staff can warn, dismiss, or exclude a review from the score.
  - **Only the Admin can remove a review.**
  - A resolved report can't be changed.
  - Staff can never write or edit a review.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | An abusive private comment is reported | P3 | **Gap:** there is no way to delete it yet. |
| 2 | An expert reports an abusive review | P2 | Exclude it, or the Admin removes it. |
| 3 | An expert's rating was hurt by a platform outage | P2 | Staff exclude that feedback from the score. |
| 4 | Scores are empty after a database change | P2 | Engineer runs the rating recompute. |

#### 23. Support cases

**In plain words.**

- **Escalation to a human:** help flows answer common questions automatically. A case goes to a human when the customer:
  - types words like "human", "complaint" or "fraud";
  - has ₹500 or more at stake;
  - or the flow cannot understand them twice.
- **Each human case gets:**
  - a reference like **FAM-2026-000412**;
  - an SLA clock;
  - a legal clock.
- **What staff can do on a case:** refund within limits, ask for evidence (due in 48 hours), read or join the chat, and decide.
- **Decisions:** they are permanent. Changes go through an appeal or a superseding decision.
- **Case lifecycle:** reopen within 14 days; auto-close 28 days after resolution; evidence purged after 180 days unless under legal hold.

**Where.**

- **Support** and **Support → (case):** Staff and Admin.
- **Support spend:** staff see their own.
- **Admin only:** legal hold, voiding a recommendation, engineering escalation, refunds above the caps.

**Routine.**

- Several times a day: the inbox, by SLA.
- Daily: SLA warning bells; overdue evidence.
- Weekly: satisfaction (CSAT) and the self-help success rate.

**Robots.** `support-sla-sweep` (every 30 minutes). It handles SLA notices, auto-close, evidence purge, chargeback and moderation deadlines, and conduct-removal lapses.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | The intervention seat is stuck | P2 | `docs/support/12-runbooks.md` §Intervention seat stuck. |
| 2 | A class or webinar won't cancel ("refund needs support") | P1 | Same runbook, §A class or webinar won't cancel. |
| 3 | **No SLA notices and no auto-close: the sweep isn't running** (it is paused pre-launch) | P1 | Same runbook, §Re-running the support sweep. It runs through the cleanup route with `CRON_SECRET`, **not** the System Jobs button. |
| 4 | Counsel asks for evidence to be preserved | P1 | The Admin places a **legal hold**. |
| 5 | **A refund was approved but never arrived, or failed** | **P0** | Same runbook, §Stuck or failed support refund. |
| 6 | **A refund is held by another door's owed refund** | **P0** | Same runbook, §A refund held by another door's owed refund. |
| 7 | **The evidence purge fails and the sweep errors every run** (privacy) | **P0** | Same runbook, §Failed evidence purge. |

**Planned, not built:**

- A refund failing for 72 hours automatically opens a case.
- Multi-admin approval.
- A published grievance-officer contact.
- An owner step to retire old support tables that production still reads.

#### 24. Moderation, trust & safety

**In plain words.**

- **Reports:** users report reviews, profiles, users or chat messages.
- **Who decides:** staff warn, dismiss or exclude; **only the Admin** suspends, bans, lifts bans or removes content.
- **A ban happens in two phases:**
  1. **Instantly:**
     - the account is banned and its sessions are ended;
     - its earnings are held;
     - its profile is un-verified;
     - its reviews are hidden.
  2. **Shortly after:**
     - upcoming sessions are cancelled with **100% refunds**;
     - chat access is removed;
     - notices are sent.

  The report shows whether each step succeeded.
- **Appeals:** they go through a support case within 6 months. An overturned appeal restores removed reviews.

**Where.** **Moderation** (Staff and Admin; ban buttons for the Admin only). **Products** for takedowns.

**Routine.** Daily: the report queue, by deadline. Takedown clocks can be **2–3 hours**. Daily: check recent bans for failed side-effects.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | A reported chat message can't be removed (an older report without a message id) | P2 | Handle it manually with the parties. |
| 2 | A ban committed, but removing chat access failed | P1 | The retry job finishes it. |
| 3 | A wrongful ban | P1 | Admin **Lift ban** (this restores chat). **Never** edit the "banned" flag by hand. |
| 4 | A conduct-removal case is undecided after 72 hours, so an automatic refund lapses | P1 | `docs/support/07-sla-sweep.md` §9. |
| 5 | **A ban's refund or notice step failed** | **P0** (money) | **Fix by hand**: the retry job does **not** cover refunds or notices. Refund each upcoming session through Issue refund. |
| 6 | **An illegal or intimate content takedown is missed (2–3 hour legal clock)** | **P0** (legal) | Act immediately. Keep someone reachable for takedown reports. |

---

### G. Platform & governance

#### 25. Compliance: data protection, erasure, retention, breaches

**In plain words.**

- **Consent:** the platform records what each person agreed to, one purpose at a time. Anything without consent is refused.
- **Erasure:** it handles **"delete my account"** requests.
- **Retention:** it keeps legally required records for fixed periods.
- **Clocks:** it runs the clocks for breaches and complaints.

Indian law (the DPDP Act and IT Rules) is the default frame.

**Where.** **Compliance**, Admin only. Its tabs:

- **Erasure requests:**
  - Erase, or Reject with a lawful ground.
- **Data breaches:**
  - "Report a breach" (needs a root cause) starts the **72-hour** Board clock.
  - Record the Board reference.
- **Failed emails.**
- **GST register.**

Staff see none of this, and sensitive learner fields are hidden from them.

**Routine.**

- Daily: complaints answered within 24 hours.
- Weekly: the retention counter runs on Sunday and only counts. Deleting is a deliberate Admin step.
- Events: breach (72 hours to the Board; **6 hours to CERT-In** for cyber incidents).
- Calendar: 31 Dec 2026 dark-pattern audit; about 13 May 2027 DPDP main duties.

**Robots.**

- `databreach-deadline-alerts` (hourly)
- `consent-retention-sweeper` (weekly)
- `prune-audit-logs`
- `auth-tokens` (180-day access-log prune, required by CERT-In)
- `reconcile-document-storage`
- `process-data-exports`

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | An erasure is blocked by live bookings, money in flight, or being an org's only owner | P3 (common) | Cancel each booking through its door (this refunds), move org ownership, then Process again. `docs/compliance/02-dpdp-and-privacy.md`. |
| 2 | An erasure stays "in progress" (a storage delete is unconfirmed) | P2 | Re-run Process; it is safe to repeat. |
| 3 | A booking slipped in during an erasure (rare race) | P2 | After processing, check the user's bookings and cancel any new one. |
| 4 | Sentry still holds an erased user's pseudonym | P3 | Known gap; it ages out. |
| 5 | A complaint SLA is breached | P1 (legal) | Answer within 24 hours, resolve within 7 days. |
| 6 | **The breach-alert job isn't running** (paused pre-launch, not yet live-tested) | P1 | Resume the fleet; until then, put breach clocks in your own calendar. |
| 7 | **The dark-pattern certificate misses 31 Dec 2026** | P1 (legal) | The director signs; an engineer fills the certificate value. `docs/compliance/06-dark-pattern-self-audit.md`. |
| 8 | DPDP May 2027 arrives with gaps open | P1 | Plan the build in Q1 2027. |
| 9 | **A personal-data breach isn't reported within 72 hours** (penalty up to ₹250 crore) | **P0** | Log it at once, notify the Board and affected users, and file CERT-In within 6 hours if it is a cyber incident. |

#### 26. Background jobs (the ticker)

**In plain words.**

- A timer wakes every 5 minutes and runs whichever of about 82 jobs are due, at most 12 at a time.
- Each job takes a "lease" so two copies never overlap, and records every run.
- **Since 5 November 2026 the whole fleet is paused** (see Section 3).

**Where.** All Admin only:

- **System Jobs:** run metrics, and **Run now** per job (one bounded slice). A lost "run now" is retried up to 3 times.
- **Stuck work.**
- **Metrics:** Staff can read.

**Routine.**

- Daily: the digest. It always arrives, so a missing digest is the alarm.
- Monthly and quarterly statutory windows:
  - invoices and referral expiry on the 1st;
  - GST register on the 2nd;
  - TDS draft on the 5th of each quarter;
  - payouts on Monday.
- After any pause or maintenance: run the overdue windowed jobs once by hand.

**The jobs by group (the important ones):**

- **Money:** payment-status and orphan reconcilers, refund retries and reconciles, earnings release, payout batch, process and reconcile, ledger check, dispute and settlement reconcilers, organisation invoices, dunning, low wallet, stuck-webhook sweeper.
- **Booking:** expire requests, trials and unpaid holds; reminders; outcome sweep; no-show detector; cancelled-session and incident settlement; maintenance booking remediation.
- **Messaging:** email retry, outbox drain, outbound webhooks, Novu probe.
- **Stream:** recording transfer and expiry, membership sync, drift check.
- **Tax:** invoice healer, e-invoice uploader, GST register, TDS draft, MSME alerts.
- **Observability:** daily digest, Sentry canary, run-request drain.
- **Housekeeping:** prunes, archives, storage reconciles. These never page anyone.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | A "run now" request is lost | P3 | It is retried 3 times, then marked failed; press again. |
| 2 | A monthly or quarterly job's first slot keeps the health probe red | P3 | Run it once by hand. |
| 3 | "Lock held" (409) | P2 | Wait for the lease to expire; **never** delete a live lease. |
| 4 | Jobs run even though the fleet is "paused" (Redis unreachable) | P2 | By design: the switch fails open. |
| 5 | A backlog doesn't drain after resuming | P2 | Review Stuck work and the first digest. |
| 6 | **The fleet is paused and everyone assumes jobs are running** | P1 now, **P0 after launch** | Resume at go-live step 1 (`docs/decisions/2026-11-06-pause-scheduled-jobs-prelaunch.md` §How to resume). |
| 7 | An important job is overdue ("JOB_OVERDUE") | P1 | Read the probe's reasons, check the run rows, run the job. `docs/start-here/08-how-we-know-a-job-did-not-run.md` §7. |
| 8 | A job keeps failing (no success for three times its cadence) | P1 | Read the run's failures, then Stuck work. |
| 9 | After the live keys, a standing config skip shows | P1 | Set the missing setting, then re-run the digest. |

**Important:** "the ticker ran" (an HTTP 200) does not mean every job succeeded. Check each job's own run row.

#### 27. Monitoring & alerting

**In plain words.** Three layers:

1. **Better Stack** answers "Is the site up? Did the jobs run?"
2. **Sentry** answers "What broke?" Free plan: **5,000 errors a month**.
3. **The back office** answers "Which customer is stuck?"

The daily digest and a Sentry canary watch the watchers.

**Pre-launch state:**

- Only the **homepage** and **`/api/health`** monitors are alerting.
- The job heartbeats, the job probe and the Sentry cron and uptime monitors are paused or disabled.
- The 8 telemetry alerts are muted until go-live step 8.
- The Sentry canary is blind until `SENTRY_STATS_TOKEN` is set.
- All alerts go to **one email inbox**. There is no phone paging until the responder seat is bought.

**Routine.**

- Daily: the digest.
- Weekly: Sentry count vs 5k.
- Monthly: vendor usage.
- **After any monitor change: open it and confirm it says "up", not just that it exists.** A heartbeat created paused once went 4 days blind.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | An error storm from one outage | P2 | Stop the source; there is per-process throttling. |
| 2 | The monitor header holds an old `CRON_SECRET` after rotation (401s) | P2 | Update all three places. `docs/maintenance/09-secret-rotation-runbook.md` §7. |
| 3 | The digest doesn't arrive | P2 | Check Resend and the job switch. |
| 4 | A monitor exists but is paused | P1 | Unpause it and confirm "up". |
| 5 | **The Sentry quota is used up: errors silently dropped** | P1 | Stop the flooding source. `.claude/skills/billing-guardrails/SKILL.md` §Billing incident runbook. |
| 6 | The Resend cap silences the alert emails | P1 | Upgrade Resend. |
| 7 | **The site or a dependency is down** | **P0** | See subsystem 28 and Section 8. |
| 8 | **The ticker is dead after launch** | **P0** | `docs/maintenance/00-betterstack-setup.md` §ticker missed-run alerts. |

#### 28. Infrastructure, hosting & maintenance mode

**In plain words.**

- **The stack:**
  - The site runs on **Netlify** (functions in Singapore).
  - It uses **one Supabase Postgres database in Mumbai**.
  - **Upstash Redis** holds fast switches.
  - A standby host is planned, with a "failback" runbook. It has never been rehearsed.
- **Maintenance mode** has two levels:
  - **Degraded:** money jobs and money writes paused.
  - **Offline:** the site shows a maintenance page.

**Where.** **Maintenance** (Admin):

- status tiles: active calls, pending payments, pending payouts, open disputes, sessions in the next 4 hours;
- **Preflight check**;
- **Start maintenance** (degraded or offline);
- **End maintenance** (needs a recovery reason);
- **Retry recovery**;
- booking remediation (cancel up to 20 affected bookings, with typed confirmation);
- history.

**Routine.**

- Daily: Upstash usage in the digest.
- Monthly: vendor meters (Netlify: 125k invocations, then a flat $25 add-on).
- Every 6 months: database password and `CRON_SECRET` rotation.
- Yearly: all other secrets; domain renewals.
- Before launch:
  - move GitHub to the Team plan with a small Actions budget;
  - tighten DMARC (email authentication) from "none" to "quarantine", then "reject".

**Before you start maintenance:**

- Run **Preflight**.
- Avoid: Monday payout time, any dispute due within 48 hours, live calls, and the next 4 hours of sessions.
- Follow `docs/maintenance/05-pre-maintenance-checklist.md` and `03-business-risks.md` §Timing recommendations.

**What can go wrong**

| # | What happens | Sev | Fix |
| --- | --- | --- | --- |
| 1 | A vendor meter runs out (Netlify, Upstash, GitHub Actions, Resend) | P1–P2 | All of these happened in 2026. Billing guardrails runbook. |
| 2 | Maintenance won't end (a health check, discount restore or chat unfreeze failed) | P1 | Read the errors, then **Retry recovery**. `docs/maintenance/06-post-maintenance-recovery.md`. |
| 3 | The maintenance switch in Redis is unreadable, so all writes are refused | P1 | `docs/maintenance/02-degraded-vs-offline.md` §Unreadable state. |
| 4 | Maintenance started during risky work (payouts, disputes, live calls) | P1 | Preflight first; follow the timing rules. |
| 5 | A test key ended up on production | P1 | `docs/start-here/10-environment-split.md` §6.3. |
| 6 | A database push left constraints missing (a timeout) | P1 | Go-live "Traps", last bullet; engineer. |
| 7 | **The free Supabase project pauses, or data is lost with no backup** | **P0** | Upgrade to Pro **before** real customers. |
| 8 | **A preview or local test damages production data** (shared database) | **P0** | Keep 2FA on every operator account; split the database before live keys (go-live Gate 1). |
| 9 | **A secret leaks** (database password, auth secret, Razorpay keys) | **P0** | `docs/maintenance/09-secret-rotation-runbook.md`. Netlify values are write-only and change only after a redeploy. Never rotate `PAN_ENCRYPTION_KEY` casually. |
| 10 | **The host fails and you need failback** | **P0** | `docs/deployment/emergency-failback-runbook.md`. Not rehearsed; schedule a drill. |

---

## 7. Chaos engineering: what can go wrong, most common to rarest

**What "chaos engineering" means here.** Chaos engineering usually means deliberately breaking parts of a live system to see whether it copes. This manual did a **desk-based version**. For each of the 28 subsystems it asked: *"What if this component, vendor, person or rule fails?"* It then traced the answer through the code and runbooks.

Nothing was broken in production to write this. Section 7.3 turns the most important scenarios into **game-day drills** you can rehearse safely on a preview.

### 7.1 The likelihood × impact map

```
                 IMPACT →
                 Low (P3)              Medium (P2)               High (P1)                  Critical (P0)
LIKELIHOOD
Very common      Slot taken, request    Refund pending >1h,       Late webhook → paid but    —
(daily)          rules, expired links,  earnings held, upload     no booking yet;
                 code refused, DRAFT    stuck, "nobody joined"    disputed no-show
                 plan not visible
Common           Lockouts, time-zone    Stream token errors,      SLA near breach; intern    Dispute deadline near;
(weekly)         confusion, held        chat removal lag,         refund over cap; Resend    jobs paused while real
                 referrals              backlog after pause       100/day cap hit             customers act (pre-launch)
Occasional       Rating recompute,      Ledger audit stuck,       Ledger/wallet drift;       Stream outage voids
(monthly)        drift job warning      payout FAILED             recording copy failing;    sessions; payout stuck
                                                                  Sentry quota exhausted     with money in flight
Rare             —                      Erasure race,             SSO IdP down for an org;   Breach not reported in 72h;
(yearly or                              Novu step failure         admin lost 2FA             GSTIN typo kills checkout;
 less)                                                                                       DB lost (no backups);
                                                                                             secret leak; host failure
```

### 7.2 The master list, ranked by how often you will meet it

**Tier 1 — Daily life.** P3/P2. Interns handle these with a friendly explanation.

1. "Slot already booked" / the request rules (too soon, too far, 3 open requests). *Subsystem 5.*
2. "Why can't anyone book me?" (not verified) / "my plan doesn't show" (draft or cache). *3, 4.*
3. Pay link or setup link expired. *2, 5.*
4. A discount code is refused. *9.*
5. A session still says "scheduled" right after it ended (the 6-hour wait). *6.*
6. A refund shows "pending" for under an hour. *11.*
7. An expert's earnings are "pending" (the normal hold). *10.*
8. "I unsubscribed but still get receipts." *20.*
9. Upload rejected (HEVC video, macro files). *14.*
10. Time looks off by an hour (zone mismatch). *7.*

**Tier 2 — Weekly.** P2/P1. Staff handle these; some go to the Admin.

11. **Buyer paid, booking not visible yet (late webhook).** Usually heals within 30 minutes. If not, **run `reconcile-payment-status`**. *8.*
12. **No-show disputes and "nobody joined".** The expert's pay waits on you. *6, 18.*
13. **A staff refund over ₹5,000 or the daily cap** goes to the Admin. *11.*
14. Chat or video token errors; can't join a call. *17, 18.*
15. Support SLA approaching a breach. *23.*
16. Recording copy retrying. *19.*
17. Payout ineligible (no bank account, cooling-off, below ₹250). *12.*
18. An erasure blocked by live bookings. *25.*
19. A held referral, a reported review, a reported product. *21, 22, 14.*

**Tier 3 — Monthly.** P1. The Admin handles these with runbooks.

20. **A chargeback arrives.** Evidence is due within about 7 days, and alerts come at 72 and 24 hours. Missing it is a **P0**. *11.*
21. A vendor quota hits its cap: Resend 100 a day, Sentry 5k a month, Novu 10k a month, the Stream tier, Upstash budget, GitHub minutes. *9 (section), 27, 28.*
22. Ledger or wallet drift found by the hourly check. *10.*
23. A payout failed or got parked. *12.*
24. An org member blocked by a program cap or an empty wallet. *15.*
25. Maintenance won't end cleanly. *28.*
26. A ban's refund or notice step failed. This must be fixed by hand. *24.*

**Tier 4 — Rare but serious.** P0. The Admin, all hands, with an engineer on call.

27. **A Stream or video outage** voids many sessions. Declare an incident. *6, 18.*
28. **The webhook signature breaks** after a secret rotation. Razorpay gives up after 24 hours. *8.*
29. **A GSTIN typo** makes every checkout refuse. *8, 13.*
30. **Seed discount codes left live at launch.** *9.*
31. **Email live mode never switched on after launch:** customers get nothing. *20.*
32. **The jobs fleet left paused after launch:** holds, refunds, payouts and alerts all stop silently. *26.*
33. **The only Admin loses 2FA.** *2.*
34. **A legal takedown misses its 2–3 hour clock.** *24.*

**Tier 5 — Very rare, catastrophic.** P0. Prevention matters more than the response.

35. **A personal-data breach** not reported in 72 hours (and 6 hours to CERT-In). *25.*
36. **Database lost or paused** on the free plan with no backups. *28.*
37. **Production data damaged from a preview or test** (shared database). *28.*
38. **A secret leak:** the database password, auth secret or Razorpay keys. *28.*
39. **RazorpayX keys changed with payouts in flight:** money is stranded. *12.*
40. **Host failure needing failback:** the runbook has never been rehearsed. *28.*

### 7.3 Game-day drills

Run one or two drills each quarter, on a **preview** environment, with interns playing the customer.

| # | Drill | How to simulate safely | What "pass" looks like |
| --- | --- | --- | --- |
| G1 | **"I paid but have no booking"** | On a preview with test Razorpay keys, complete a payment, then block the webhook (or use the razorpay test-webhook tooling). | An intern finds the payment in **Trace**, sees it in Stuck work, and the Admin runs `reconcile-payment-status`. The booking appears. Under 30 minutes, no database edits. |
| G2 | **Chargeback with 24 hours left** | Use a seeded dispute in test mode. | The Admin uploads evidence and submits; the hold on the expert's earnings shows. |
| G3 | **Expert no-show** | Book a test session, have only the learner join. | The outcome appears on the needs-decision card. An intern confirms; the refund and the strike follow. |
| G4 | **Intern over the refund cap** | An intern tries a ₹6,000 support refund. | It is refused with "admin required"; the intern escalates; the Admin completes it with a reason. |
| G5 | **Lost phone** | An intern "loses" their authenticator. | The Admin verifies identity on a call and **Resets 2FA**. Then run the same drill for the Admin, to prove a **second admin** exists. |
| G6 | **Planned maintenance** | Start **Degraded** on a preview, then end it. | Preflight was read first; End maintenance succeeds; the history shows a recovery reason. |
| G7 | **Video outage** | Pretend Stream failed for 1 hour of sessions. | The Admin declares an incident window; `settle-platform-incidents` produces remedies. |
| G8 | **Breach notification** | A tabletop exercise, no system change. | Within 1 hour the team has drafted the Board notice and the CERT-In report, and knows where to log the breach. |
| G9 | **Vendor cap** | Review the Resend and Sentry dashboards together. | Everyone can find the current usage in under 5 minutes and knows the upgrade path. |
| G10 | **Failback** | An engineer-led rehearsal of `docs/deployment/emergency-failback-runbook.md` on a non-production host. | The steps are timed; the result is compared to the 90-second target. |

### 7.4 Ten preventive actions that remove the most risk

These are ranked by how much risk each one removes for the effort.

1. **Create a second Admin account** and store both admins' backup codes offline.
2. **Upgrade Supabase to Pro** (backups), then **split the production database** from dev and previews.
3. **Renew familiarisenow.com** (it expires 2027-01-13) and turn on auto-renew. Do the same for practitionist.com.
4. **Sign the dark-pattern self-audit before 31 Dec 2026.** Name the grievance officer.
5. Follow the **go-live sequence in order** (Section 10.1). Never skip "resume jobs", "email live" or "deactivate seed codes".
6. Set **`SENTRY_STATS_TOKEN`** so the canary works. Upgrade Resend before any broadcast.
7. **Unpause and read back** every Better Stack monitor at launch. Buy the responder seat so P0s can ring a phone.
8. Put every legal date from Section 5.5 into a shared calendar with reminders.
9. Write a **one-page "who to call" sheet**: your engineer, your accountant (CA), your lawyer, and the Razorpay, Stream and Supabase support contacts.
10. Run drills **G1, G2 and G5** before launch.

---

## 8. Incident playbook: what to do when something breaks

### 8.1 The five steps (for anyone)

1. **Notice and label.** Give it a P-level using Section 1. If unsure, call it higher.
2. **Tell.**
   - Staff tell the Admin right away for P0/P1, by phone for P0.
   - Write one line in the team channel: *what, since when, who is affected, P-level.*
3. **Contain.** Stop it getting worse. For example:
   - suspend a compromised account;
   - start **Degraded** maintenance if money writes are going wrong;
   - take down a harmful product.
4. **Fix, using a door and a runbook.**
   - Find the subsystem in Section 6, follow its "Fix" column, and open the cited runbook.
   - **Never edit money or bookings in the database by hand.**
5. **Close and learn.** Write down what happened, the customer impact and the money impact, and what will stop it happening again. For P0s, do this within 48 hours.

### 8.2 Response targets

| Level | First response | Customer update | Resolution target |
| --- | --- | --- | --- |
| P0 | 15 minutes | Within 1 hour, then every 2 hours | Contain within 1 hour; fix the same day |
| P1 | 1–2 hours | Same day | Same day |
| P2 | Next working day | When fixed | 2–3 working days |
| P3 | Normal queue | With the answer | When convenient |

### 8.3 Customer message templates

**Paid but no booking (P1):**
> "Thanks for your payment — we can see it on our side. Your booking is being confirmed and will appear within the next 30 minutes. If anything goes wrong, you'll get a full refund automatically; you don't need to do anything. Reference: FAM-…"

**Session voided by an outage (P0):**
> "We're sorry — a problem on our video provider affected your session on [date]. You will receive [a make-up session / a full refund] automatically. No action is needed from you."

**Refund timing (P3):**
> "Your refund of ₹X was issued on [date]. Card refunds usually reach your account within 7 working days; UPI is often faster."

### 8.4 When to call an engineer

- Anything in Tier 4 or Tier 5 (Section 7.2).
- Any "books don't hang together" ledger finding.
- Any error that keeps coming back after a runbook fix.
- Anything that would need a database edit.
- Any secret rotation.
- Any failback.

---

## 9. Vendors, quotas and bills that can surprise you

| Vendor | Plan / free allowance | What happens at the cap | Check |
| --- | --- | --- | --- |
| **Netlify** (hosting) | 125,000 function calls a month (legacy Pro) | A flat $25 add-on, then billed per 500k | Monthly |
| **Supabase** (database) | **Free: no backups**, pauses after about a week idle, 500 MB | With the spend cap on, blocked | **Upgrade before launch** |
| **Upstash Redis** | Pay-as-you-go with a budget | Commands rejected: rate limits and maintenance reads fail | Daily (digest) |
| **Sentry** | 5,000 errors a month | Errors **silently dropped** | Weekly |
| **Better Stack** | Free: 10 monitors, email only | — | After every change |
| **Resend** (email) | **Free: 100 a day, 3,000 a month** | Sends blocked (and alerts go silent) | Weekly; upgrade before launch |
| **Novu** (bells) | 10,000 runs a month, dev and prod **combined** | Refused | Weekly |
| **Stream** (chat and video) | About 1–2k monthly active users; about 333k video minutes | A price cliff to about $399–499 a month | Weekly |
| **Cloudflare R2** (files) | 10 GB plus an operations allowance | Billed per use | Monthly |
| **GitHub Actions** (CI) | Included minutes; budget was $0 | CI blocked (happened 17 Oct 2026) | Monthly |
| **Razorpay** | No quota | A fee per transaction | Monthly settlement review |

**Payment tips.**

- Keep a **second funded card** on every paid vendor.
- Indian e-mandates are capped at ₹15,000 per transaction.

_Go technical:_ `.claude/skills/billing-guardrails/SKILL.md` and its per-vendor references.

---

## 10. Owner-only steps and things that are not built yet

### 10.1 The go-live sequence (owner, in this order)

1. **Resume the job fleet** (the `ops:active_cron_platform` switch).
2. **Rotate the exposed secrets.**
3. **Money settings:**
   - GST status;
   - approve a fee schedule;
   - set the referral budget;
   - **deactivate the seed discount codes**;
   - set the payout constants;
   - fix plans priced below the floor;
   - get a **TAN** and the accountant's **written TDS answer**.
4. **Get a clean daily digest.**
5. **`EMAIL_DELIVERY_MODE=live`.**
6. Check for leftover sandbox identities; reset only if any exist.
7. **Live Razorpay keys.** Only after a **separate production database** (Gate 1). Then two live ₹1 tests: a checkout and a full refund.
8. **Unpause the 8 telemetry alerts.**
9. Buy the Better Stack **responder seat** (phone paging).
10. Buy the **static-IP proxy** for RazorpayX.
11. **Payout canary:** at least ₹250, with live payouts on (Gates 2–4).
12. **Split the Stream app**, so dev stops using production's quota.
13. Turn on Stream attendance.
14. Novu production sync (done).
15. GitHub Team plan with an Actions budget.
16. Grievance officer and the dark-pattern audit.

**Company prerequisites before Razorpay live:**

- company PAN;
- a current account with the capital deposited;
- INC-20A filed;
- Razorpay activated as a company, with the legal pages live.

_Go technical:_ `.claude/skills/go-live/SKILL.md`, `docs/finance/70-operations/07-go-live-checklist.md`.

### 10.2 Other owner-only powers

- Hold `CRON_SECRET` (stored in three places) and all vendor credentials.
- Pause or unpause monitors, and read them back.
- Change the database schema, run database scripts, approve any database write.
- Switch `ENABLE_LIVE_PAYOUTS`, `EMAIL_DELIVERY_MODE` and the GSTIN.
- Run retention deletions deliberately.
- Approve the lawful grounds for refusing an erasure.
- Sign compliance certificates; name the grievance officer.
- Renew domains; buy plans and seats.

### 10.3 Not built yet: know the workaround

| Gap | Workaround today |
| --- | --- |
| No page for discount codes, the trial price floor, the TDS CSV, parked payouts, or webhook requeue | Owner or engineer via API or approved SQL |
| Staff can't be permanently off-boarded | Suspend for 365 days and set a reminder |
| No in-app recovery if the only Admin loses 2FA | **Keep two Admins** |
| No staff door to cancel a paid trial | Ask the learner or expert, or the Admin refunds |
| A ban's refund and notice steps don't auto-retry | Refund upcoming sessions by hand |
| No antivirus scan on digital products | Act fast on reports; take down |
| No deleting abusive private session comments | Note it on the case; escalate |
| No free rebook after a voided session | Refund |
| No two-way calendar sync | Calendar links only |
| GSTR-3B, annual returns, TDS deposit, Form 16A/131 | The accountant does them manually |
| DPDP self-serve data requests, multilingual notices, processor register | Must be built before about May 2027 |
| Expert-funded coupons, early-bird, the 30-day prior-price history | The prior-price rule applies from 1 Jan 2027 — plan it |

---

## 11. Glossary

| Term | Plain meaning |
| --- | --- |
| **Admin / Staff** | The two back-office roles: you, and your interns. |
| **Door** | A back-office button that changes money or state safely, with a reason and an audit record. |
| **Step-up** | Re-confirming your sign-in in the last 15 minutes before a sensitive action. |
| **Hold (tentative)** | A slot or seat reserved while someone pays. |
| **Capture** | Razorpay confirming the buyer's money was actually taken. |
| **Webhook** | A message Razorpay or Stream sends us when something happens. |
| **Orphan / parked capture** | Money received with no booking attached yet. |
| **Reconciler / sweep / healer** | A background job that finds and fixes mismatches. |
| **Ledger** | The permanent, balanced record of every rupee. |
| **Drift** | The running totals disagree with the ledger. |
| **Earnings hold** | A waiting period before an expert's money can be paid out. |
| **Payout batch** | The weekly Monday bundle of expert payments. |
| **Dispute / chargeback** | The buyer's bank pulling money back; it has a hard deadline. |
| **Credit note** | The tax document that reverses an invoice when we refund. |
| **TDS 194-O** | Tax we withhold from expert payouts and deposit monthly. |
| **GSTIN** | The GST registration number; setting it switches GST on. |
| **Dead letter** | A message (email or bell) that failed repeatedly and waits for a human. |
| **Outbox** | The database list where messages wait before being sent. |
| **Ticker / fleet** | The 5-minute timer and the ~82 jobs it runs. |
| **Digest** | The daily summary email at about 09:20 IST. |
| **Needs attention / Stuck work** | The back-office queues of things the robots couldn't finish. |
| **Session outcome** | The verdict on whether a session really happened. |
| **48-hour report window** | Time for either side to dispute a negative verdict before it becomes final. |
| **Incident (declared)** | An Admin's statement that the platform failed in a time window, which triggers remedies. |
| **Erasure** | Deleting a person's data on request (DPDP). |
| **Maintenance — Degraded / Offline** | Money writes paused / the whole site paused. |
| **Failback** | Switching hosting to the standby platform in an emergency. |
| **SLA** | The time we promise to answer or resolve a support case. |

---

## 12. Go technical: where the detail lives

| Topic | Start here |
| --- | --- |
| Whole platform | `docs/start-here/README.md`, `04-platform-architecture.md` |
| Booking | `docs/start-here/01-booking-system-hld.md`, `docs/booking/05-troubleshooting-and-changelog.md` |
| Money | `docs/start-here/02-money-system-hld.md`, `docs/finance/70-operations/05-money-runbooks.md`, `02-admin-money-doors.md` |
| Support | `docs/start-here/05-support-system-design.md`, `docs/support/12-runbooks.md` |
| Chat and video | `docs/start-here/06-chat-and-video-system-hld.md`, `docs/stream/troubleshooting.md` |
| Enterprise | `docs/start-here/07-enterprise-system-design.md`, `docs/enterprise/50-operations/02-runbooks.md` |
| Jobs and monitoring | `docs/start-here/08-how-we-know-a-job-did-not-run.md`, `docs/jobs/01-cron-jobs-reference.md`, `docs/observability/00-system-design.md` |
| Infrastructure and maintenance | `docs/start-here/09-infra-and-maintenance-sre-orientation.md`, `docs/maintenance/`, `docs/deployment/emergency-failback-runbook.md` |
| Environments | `docs/start-here/10-environment-split.md` |
| Files | `docs/start-here/11-files-and-media-hld.md`, `docs/storage/03-file-runbooks.md` |
| Compliance | `docs/compliance/00-overview.md`, `05-india-compliance-calendar.md` |
| Sign-in | `docs/authentication/failure-modes.md`, `staff-onboarding.md` |
| Permissions (code) | `lib/auth/backoffice-permissions.ts`, `lib/support/money-policy.ts` |
| Intern training | `docs/team/platform-testing-playbook.md`, `docs/guides/app-demo-tour.md` |

---

## Deprecated & Superseded Approaches

- **Separate admin and staff dashboards** (`/dashboard/admin/**` and `/dashboard/staff/<id>/**`) were merged into one back-office tree, where the role decides what you can do. Old staff URLs with an id in them now answer "not found".
- **"Approval Payments"** as a separate screen was retired. Requests awaiting payment are an Appointments tab.
- **Stripe** was removed. Razorpay and RazorpayX are the only payment rails.
- **Live join/leave tracking for attendance** was replaced by reading Stream's settled attendance record once after the call.
- **The older staff testing playbook's mention of four payment gateways** is out of date. Use this manual and the money docs.
