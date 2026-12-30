---
title: Security headers
type: reference
audience: engineers adding a third-party origin or changing a response header
status: live
last-reviewed: 2026-12-29
---

# Security headers

Which headers every response carries, and how the Content-Security-Policy (CSP) is enforced. All of them are set in `headers()` in `next.config.mjs`, for every path.

## The headers

| Header                                | Value                                                          | What it does                                                                                                                  |
| ------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `Content-Security-Policy-Report-Only` | `CSP_DIRECTIVES`                                               | Named `Content-Security-Policy` in an enforced build                                                                          |
| `Reporting-Endpoints`                 | `csp-endpoint="<Sentry security URL>"`                         | Only in an enforced build with `CSP_REPORT_DSN`                                                                               |
| `Strict-Transport-Security`           | `max-age=63072000; includeSubDomains; preload`                 | Two years of HTTPS only                                                                                                       |
| `X-Frame-Options`                     | `DENY`                                                         | No site may frame a page                                                                                                      |
| `X-Content-Type-Options`              | `nosniff`                                                      | The browser does not guess content types                                                                                      |
| `X-DNS-Prefetch-Control`              | `off`                                                          | No speculative DNS lookups                                                                                                    |
| `Referrer-Policy`                     | `strict-origin-when-cross-origin`                              | Other sites learn the origin only                                                                                             |
| `Permissions-Policy`                  | `camera=(self), microphone=(self), geolocation=(), payment=()` | Calls need camera and microphone; `payment=()` turns the browser's Payment Request API off for the page and every frame in it |

`poweredByHeader: false` removes `X-Powered-By`.

**Only production may be indexed.** The dev site and every deploy preview also send `X-Robots-Tag: noindex, nofollow` on each path. The build decides it from Netlify's `CONTEXT` (`NOINDEX_DEPLOY`), so a production build cannot send it. `__tests__/lib/noindex-deploys.test.ts` pins both halves.

**Two routes differ.** The downloads of a session document (`/api/appointments/:appointmentId/documents/:documentId/download`) and of a plan material (`/api/plans/materials/:materialId/download`) may be previewed inline by the app's own pages. They send `X-Frame-Options: SAMEORIGIN`, `frame-ancestors 'self'` and `object-src 'self'`. The rest of the policy is the same.

## Report-only or enforced

The build decides. Only `ENABLE_CSP_ENFORCE=true` enforces, and the value is read when `next.config.mjs` is evaluated, so a change takes effect at the next deploy.

The policy ships report-only because one missing origin under enforcement would break Razorpay checkout or Stream calls for everyone at once. A report-only policy sends **no reports**: the browser would post them straight to Sentry, past every filter, and each is a billed error on a small monthly quota. A report-only header also stops no injection, so it is a stage, not the end state.

```mermaid
flowchart LR
  accTitle: Report-only against enforced build
  accDescr: A resource outside the allow-list loads and is only logged in the browser console in a report-only build. In an enforced build it is blocked and reported to Sentry.
  R["Resource outside<br/>the allow-list"]
  B{"Built with<br/>ENABLE_CSP_ENFORCE=true?"}
  L["Loads, console<br/>line only"]
  X["Blocked"]
  S["Report to Sentry"]
  R --> B
  B -->|"no"| L
  B -->|"yes"| X
  X --> S
```

The report URL is built from `CSP_REPORT_DSN` as `https://<host>/api/<project>/security/?sentry_key=<key>`, with `sentry_environment` when `NEXT_PUBLIC_SENTRY_ENVIRONMENT` is set. It is sent as both `report-uri` (the only form some browsers know) and `report-to csp-endpoint`. Without a usable `CSP_REPORT_DSN` there is no report directive at all; the app's own `NEXT_PUBLIC_SENTRY_DSN` is never used.

**Reports have their own key** because each one is a billed error on the shared monthly quota, and one missed address on a busy page sends one report per view. Disabling that key in Sentry stops them with no deploy and no effect on the app's errors. Sentry's per-key rate limits need its Business plan, so on the free plan the key is an off switch, not a cap.

Switching enforcement on and rolling it back are in the [CSP runbook](../50-operations/02-runbooks.md#content-security-policy-csp).

## The policy

These are the hosts the code allows today; `next.config.mjs` is the source. In the table, "Stream" means `*.stream-io-api.com`, `*.stream-io-video.com` and `*.stream-io-cdn.com`, and "R2" means `*.r2.cloudflarestorage.com`.

| Directive         | Allowed                                                                                                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default-src`     | `'self'`                                                                                                                                                                                       |
| `script-src`      | `'self' 'unsafe-inline' 'unsafe-eval'`, `checkout.razorpay.com`, `*.sentry.io`, `*.getstream.io`, `*.supabase.co`, `challenges.cloudflare.com`                                                 |
| `connect-src`     | `'self'`, `*.getstream.io` (HTTPS and WSS), Stream (HTTPS; WSS except the CDN), `*.supabase.co`, R2, `api.razorpay.com`, `lumberjack.razorpay.com`, `*.sentry.io`, `*.novu.co` (HTTPS and WSS) |
| `img-src`         | `'self' data: https: blob:`                                                                                                                                                                    |
| `media-src`       | `'self' blob:`, `*.getstream.io`, `*.stream-io-cdn.com`, `*.stream-io-api.com`, `*.supabase.co`, R2                                                                                            |
| `style-src`       | `'self' 'unsafe-inline'`                                                                                                                                                                       |
| `frame-src`       | `'self' blob:`, `*.supabase.co`, `checkout.razorpay.com`, `api.razorpay.com`, `app.netlify.com`, `challenges.cloudflare.com`                                                                   |
| `font-src`        | `'self' data:`                                                                                                                                                                                 |
| `frame-ancestors` | `'none'`                                                                                                                                                                                       |
| `object-src`      | `'none'`                                                                                                                                                                                       |
| `base-uri`        | `'self'`                                                                                                                                                                                       |
| `form-action`     | `'self'`                                                                                                                                                                                       |
| `report-uri`      | The Sentry URL, enforced builds only                                                                                                                                                           |
| `report-to`       | `csp-endpoint`, enforced builds only                                                                                                                                                           |

Reasons that are not obvious from the list:

- **Stream does not run on `getstream.io`.** That is its website. REST and both websockets use `stream-io-api.com`, the client picks a media server through `stream-io-video.com`, and recordings and chat attachments come from `stream-io-cdn.com`. No wildcard spans the others. Confirm a new Stream host against a browser network log, not the vendor's documentation. `getstream.io` stays for some static files.
- **Razorpay serves its checkout frame from `api.razorpay.com`** as well as `checkout.razorpay.com`. Checkout is the riskiest path: a missing `frame-src` or `script-src` entry breaks payments.
- **Razorpay's checkout script posts its logs to `lumberjack.razorpay.com`** from our page. Left out, an enforced policy would block that call and send Sentry a report each time a checkout opens.
- **Resend and Upstash are absent** because only the server calls them, and the policy binds the browser.
- **`'unsafe-eval'` stays.** Stream's background-filter and noise-cancellation add-ons would need it, and it adds little beside `'unsafe-inline'`, which Next.js's inline runtime chunks still require.
- **`worker-src` is absent** because nothing constructs a worker. Those add-ons would need it (`blob:` and `wasm-unsafe-eval`), and it falls back to `default-src` until then.
- **`object-src`, `base-uri` and `form-action`** close gaps that `default-src` does not. The app has no `<object>`, `<embed>` or `<base>`, so an injected `<base>` cannot re-point relative links. Its forms post to itself, so an injected form cannot send credentials elsewhere.

## Check a deployment

```bash
curl -sI https://<host>/ | grep -iE 'content-security|reporting-endpoints|strict-transport|x-frame'
```

A report-only build shows `content-security-policy-report-only`, ending in `form-action 'self'`. An enforced build shows `content-security-policy`, ending in `report-uri …; report-to csp-endpoint`, and a `reporting-endpoints` line. An enforced build with no `report-uri` had no usable `CSP_REPORT_DSN`.

## Where in code

- `next.config.mjs`: `CSP_DIRECTIVES`, `securityHeaders`, `inlinePreviewHeaders`, `sentryCspReportUrl()`
- `netlify.toml` adds only cache headers and redirects

## Deprecated & Superseded Approaches

- **Reports from report-only builds.** They filled the error quota. Do not add a report directive back to the report-only policy.
- **Stripe origins in the policy.** Razorpay is the only gateway.
