---
title: The environment split
type: explanation
band: start-here
audience: intern
status: live
last-reviewed: 2026-12-24
---

# The environment split: what differs between local, previews, the branch deploy and production

Read this before you test anything on a deploy preview or `dev.familiarisenow.com`, and before you change an environment variable in Netlify. There are four places the app runs and **two databases**. Production reads and writes `familiarise-prod`. Local checkouts, previews, the `dev` branch deploy and CI read and write `familiarise-dev`, which holds only seed and test data. A preview is a sandbox for the database, Redis and storage, but not yet for Stream and some other vendor keys.

## 1. The four environments

| Environment    | Where it runs                                              | `NEXT_PUBLIC_SENTRY_ENVIRONMENT`    |
| -------------- | ---------------------------------------------------------- | ----------------------------------- |
| Local          | `next dev` on your machine, with your `.env`               | `development`, or unset             |
| Deploy preview | One Netlify URL per pull request (`deploy-preview-<n>--…`) | `preview`, set by Netlify's context |
| Branch deploy  | `dev.familiarisenow.com`, built from `dev`                 | `preview`, set by Netlify's context |
| Production     | `familiarisenow.com`                                       | `production`                        |

Netlify's `CONTEXT` variable exists only while the site builds, and every deploy runs with `NODE_ENV=production`, so neither can tell a preview from production at runtime. The inlined `NEXT_PUBLIC_SENTRY_ENVIRONMENT` is the marker the code reads: it decides the operator 2FA exemption (`lib/auth/qa-accounts.ts`), the Turnstile hostname check and test-key guard (`lib/auth/captcha.ts`), and whether a deploy may run background jobs (`jobsMayRunHere()` in `lib/cron/dispatch-refusal.ts`).

## 2. What is shared

This is the state as recorded on 13 December 2026. The per-name table, and how each separation was proved, is in [the vendor environment reference](../deployment/vendor-environment-separation.md). Steps still to come are planned for go-live.

| Concern                 | Local, previews and branch deploy                                                      | Production                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Database and Storage    | `familiarise-dev`                                                                      | `familiarise-prod`                                                                   |
| Upstash Redis           | The `familiarise-e2e` database (a laptop once its `.env` is switched)                  | The `Familiarise` database                                                           |
| R2 buckets              | The non-production buckets; scoping the production token to the new buckets is pending | Its own buckets                                                                      |
| Novu                    | The development key                                                                    | The production key                                                                   |
| Stream (chat and video) | The **production Stream app** (`STREAM_API_KEY`, `NEXT_PUBLIC_STREAM_API_KEY`)         | The same app                                                                         |
| Resend and email        | The same key; `EMAIL_DELIVERY_MODE` unset means allowlist                              | Allowlist until launch, then `live` (planned)                                        |
| Razorpay                | Test keys (`rzp_test_`), or unset on a laptop                                          | **Test keys until launch**, allowed by `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION=true` |
| `BETTER_AUTH_SECRET`    | The same value, shared with production                                                 | A new one at go-live (planned)                                                       |
| Turnstile captcha       | Cloudflare's always-pass test keys                                                     | Real keys, with a hostname check                                                     |
| Background jobs         | Run under `next dev`; refused on deploys with 409 `JOB_RUN_PRODUCTION_ONLY`            | Run on the ticker                                                                    |

Four rows surprise people.

- **Stream is one app until launch**, on purpose, because every Stream user before launch is a mock account. A call started on a preview lands in the same app as production's. At go-live production gets a new app and this one becomes the development app, so previews and laptops change nothing (planned, [go-live checklist](../finance/70-operations/07-go-live-checklist.md#part-9-dev-and-production-use-separate-vendor-accounts)).
- **Razorpay is on test keys everywhere, production included.** The client refuses a test key on production at boot unless `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION=true`, and that variable must be deleted when the live keys go in (`lib/payments/core/razorpay.ts`).
- **Email is held for everyone outside the allowlist.** With `EMAIL_DELIVERY_MODE` unset, `lib/email/delivery-guard.ts` lets mail through only to `familiarisenow.com` addresses and `EMAIL_ALLOWLIST`; the rest is stored as a dead letter marked `held:pre-launch` ([email](../email/README.md)).
- **Never put a Turnstile test key on production.** The captcha then verifies every token against an always-fail secret, so sign-up, password reset and code resends answer 403 until the real keys are back. Each cold start logs `AUTH_CAPTCHA_TEST_KEYS_IN_PRODUCTION`. With the keys unset the auth pages run without a captcha and the log says `AUTH_CAPTCHA_DISABLED`, while on a deployed build the contact form refuses every submission.

## 3. Why real operators keep 2FA on previews

Operators are the `STAFF` and `ADMIN` accounts that use the back office. Before the split a preview was a public URL running new code against production data, so a leaked admin password plus a skipped second factor would have opened production. Previews now read the dev project, which closes that door. Relaxing the rule is now a product choice, not a security hole, and until the owner makes it, a real operator is challenged for a code on every deployment.

Only a short list of designated QA accounts skips it, and `isQaOperatorExemptFrom2fa()` requires all three: the user is `STAFF` or `ADMIN`, the address is one of the exact list on `qa.familiarise.invalid`, and the environment is `preview` or `development`. A missing or unexpected value enforces 2FA. The full policy is in [staff onboarding](../authentication/staff-onboarding.md#9-two-factor-policy-seeds-and-qa-operators).

## 4. Which QA account to use for what

Every seeded operator is on `qa.familiarise.invalid`. `.invalid` is reserved and never resolves, so no reset or lockout e-mail can reach these accounts. They share the password in `SEED_OPERATOR_PASSWORD`, which the lead holds. Never paste it into a doc, prompt or pull request.

| Account                                                | Second factor                              | Use it for                                                                 |
| ------------------------------------------------------ | ------------------------------------------ | -------------------------------------------------------------------------- |
| `qa-staff-1`, `qa-staff-3`, `qa-staff-4`               | None off production (exempt, not enrolled) | Everyday back-office QA on local, previews and the branch deploy           |
| `qa-admin-1`, `qa-staff-2`, `qa-staff-5`, `qa-staff-6` | TOTP, enrolled by the seed                 | Testing the 2FA flows (challenge, backup codes, step-up) and production QA |

For a TOTP account, print the current code:

```bash
npm run qa:totp -- qa-admin-1@qa.familiarise.invalid
# 482913  (17s left)
```

The code is derived from `BETTER_AUTH_SECRET`, so it must be the same secret as the deployment you sign in to. Every Netlify context shares it today, and the main checkout's `.env` holds it, so run the command where that `.env` is loaded. Do not pipe it from `netlify env:get` inside a git worktree: the worktree is not linked to the site, so the CLI prints a sentence instead of the secret. No offline check proves a clean-looking secret is the deployment's, so after any seed or repair, finish with one real TOTP sign-in as `qa-admin-1` on a preview.

**Example.** Asha needs to check that a staff member can see the support inbox on her pull request's preview. She signs in as `qa-staff-1@qa.familiarise.invalid` and lands in the back office with the password alone. To check "Reset 2FA" she signs in as `qa-admin-1@…`, meets the challenge, runs `npm run qa:totp`, and types the code. With two seconds left she waits for the next one.

## 5. Traps that look like a broken app

- **A 500 on the TOTP step, with `invalid tag` in the function log,** means the stored row was sealed with another secret. Previews, the branch deploy and local checkouts share the dev database, so one seed or repair with the wrong secret breaks every TOTP operator. The fix is the repair script, run by the owner with the main `.env` ([staff onboarding](../authentication/staff-onboarding.md#how-the-seed-enrols-the-totp-operators)). Production holds no QA operator.
- **Email codes cannot be read back.** The database stores them hashed, and a held outbox mail carries a placeholder body, so a QA brief must not tell an agent to read a code from either.
- **The seed refuses production** outright, and on a Supabase URL it needs `SEED_TARGET_CONFIRM` to equal the project ref in `DATABASE_URL`, so a seed cannot be pointed at the wrong project.
- **Writing QA rows.** An agent may run data writes on `familiarise-dev` through the Supabase tooling without a prompt. Schema changes never go that way (`prisma/AGENTS.md`).

Other vendor and seed facts are in [database environment facts](../deployment/database-environment-facts.md).

## 6. What the split changed, and what it did not

The split is done: two Supabase projects, each built from the versioned migration history ([the split plan](../deployment/db-split-plan.md), [the decision](../decisions/2026-12-11-production-is-todays-project.md)). It had to come before the first live Razorpay key, because the old database held test-mode earnings and owed-refund markers that live payouts would have paid with real money. Previews now read only dev data, so the seed and the repair script no longer write to production and the load test can run against dev. Previews could run background jobs against their own data, but still refuse them. The split moved only the database; each other vendor needs its own change.

## Glossary

- **Deploy preview:** the Netlify build for one pull request, on its own URL.
- **Branch deploy:** the Netlify build of the `dev` branch.
- **Operator:** a `STAFF` or `ADMIN` account.
- **TOTP:** the six-digit code an authenticator app replaces every 30 seconds.
- **Fail closed:** when a setting is missing or wrong, the system refuses.

## Where in code

- `lib/auth/qa-accounts.ts`, `lib/auth/captcha.ts`, `lib/cron/dispatch-refusal.ts`
- `lib/email/delivery-guard.ts`, `lib/payments/core/razorpay.ts`
- `prisma/seedFiles/seed-target.ts`, `seed-two-factor.ts`
- `scripts/auth/qa-totp.ts`, `scripts/auth/repair-qa-operator-2fa.ts`

## Deprecated & Superseded Approaches

- **One database for every environment.** Every context read and wrote production's rows, so a preview was new code pointed at live data.
- **Enrolling QA operators by hand.** It stored a secret nobody could reproduce; the seed now writes every TOTP operator.
- **Leaving Turnstile keys unchecked on production.** A copied test key would pass every bot or block sign-up.
- **Creating a separate development Stream app before launch.** It was deferred, and the direction is now reversed.
