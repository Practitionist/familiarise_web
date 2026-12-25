# What breaks only on the deployed build

## 1. Server PDFs: React error #31 on Netlify

`renderToBuffer` fails with `Minified React error #31` while tests and local runs pass. `@react-pdf/renderer` is external to Next, so its reconciler loads the project's React 18 while route code is compiled against Next's vendored React: two Reacts meet.

- Start every PDF component file with `/** @jsxImportSource @/lib/pdf/react-runtime */`, which resolves JSX the way the reconciler resolves React.
- Keep `node_modules/react/**` and the fonts in `outputFileTracingIncludes` for each PDF route: the tracer cannot see that `require`.
- Do not "fix" it with `serverExternalPackages` (already external), `transpilePackages` (worse) or an npm `overrides` pin (left a duplicate).
- `__tests__/pdf/statutory-pdf-jsx-runtime.test.ts` pins it.

## 2. Pool of one: global client inside a transaction

It waits for a second connection that never frees and reports `timeout exceeded when trying to connect`, only on a deploy. Every helper in `$transaction` takes `tx` (`AGENTS.md` section 2.1). Work after commit, and any `.catch` that writes a system event, runs outside the transaction.

## 3. `after()` is best-effort

Netlify supports it, but the function ceiling and a crash still end it. Call it through `scheduleAfter()` (`lib/api/after-safe.ts`), since a bare `after()` throws outside a request. Bound it with deadlines and SDK timeouts. Never put money truth in it: write the outbox row in the transaction (reading recipients through `tx`), run only the vendor attempt in `after()`, and keep a sweep that heals what was lost.

## 4. Netlify behaviour

- Scheduled functions run only on the published deploy. Variables change at the next deploy. `CONTEXT` is not set at function runtime, so use an explicit variable per context.
- Function logs need the deploy permalink ([recipes](../../deployment/netlify/mcp-and-cli.md)). A preview's state is in the commit **status**, not check-runs: `gh api repos/<owner>/<repo>/commits/<sha>/status`. Use previews for signed-in money journeys.
- A route that sends nothing is cut at about 26 s while the function runs on; the hard limit is 60 s ([limits](../../deployment/netlify/platform-limits.md)). Retry budgets and silent admin routes fit under 25 s.
- Keep `preloadEntriesOnStart: false` and `appDocumentPreloading: false` in `next.config.mjs`; the defaults stalled every cold start.
- A blocked event loop fires every timer late. Before arming a probe budget, yield once, and treat a timeout that woke at over twice its budget as stale (`lib/health/probe.ts`).

## 5. App Router client traps that fail silently

- Write URL state with `replaceUrl()` (`lib/navigation/history.ts`). Passing `window.history.state` moves the address bar but not `useSearchParams` (lint bans it). The explore filter hooks still mirror the URL into state; do not copy them.
- To recover in `error.tsx`, use `startTransition(() => { router.refresh(); reset(); })`. Decide a retry on every render, not once in `useState`, or a failed retry spins for ever (`components/dashboard/DashboardRouteError.tsx`).
- `keepPreviousData` placeholders belong to the previous tab, so never draw the new tab's empty state from them.

## 6. Running on more than one host

Follow `AGENTS.md` section 2.5 and [deployment](../../../../docs/deployment/README.md): client IP only from the middleware stamp, `Vary: Cookie` beside `Netlify-Vary`, `output: "standalone"` only with `NEXT_STANDALONE`, `sharp` excluded only on Netlify and Vercel, transfers over 4 MB by signed URL, and the standby ticker gated by the fleet switch.

## 7. Pull request trains

- CodeRabbit completion and allowances: [comment triage](../../workflow/references/pr-comment-triage.md#pr-review-policy-and-quota-checks). A green check or a zero thread count does not prove a review.
- With "branches must be up to date", merge one at a time: `gh pr update-branch <n>`, wait for CI, merge, next. Put triage fixes and the `dev` merge in one push to save review slots.
- Fleets, models, worktrees and resume after a limit: [model orchestration](../../workflow/references/model-orchestration.md). In a long campaign, update a resume queue after every event, and have each monitor print one final line.
