---
title: Netlify limits and build
type: explanation
audience: engineers who write routes, jobs or build settings
status: live
last-reviewed: 2026-12-26
---

# Netlify limits and build

This page answers one question: what does the host limit, and why is the build configured this way? Read it before you add a slow route, a long job or a large dependency. Day-to-day operation is on [Operating the Netlify site](./netlify.md).

## 1. The limits

| Limit                      | Value                                                                                                             | What it means here                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Synchronous function       | 60 s, not configurable                                                                                            | A page render that has started streaming is bounded by this             |
| Edge wait for a first byte | about 26 s (measured), 37 to 38 s on the middleware path (Netlify support)                                        | A route that awaits everything and then returns JSON is bounded by this |
| Scheduled function         | 30 s, published deploys only                                                                                      | The ticker only dispatches; the work runs in the request it posts to    |
| Background function        | 15 minutes, answers 202 at once, retried after 1 minute and again after 2                                         | Does not run on deploy previews                                         |
| Request and response body  | 6 MB buffered (about 4.5 MB of binary, which is base64-encoded), 20 MB streamed, 256 KB for a background function | Large files use signed storage links                                    |
| Function package           | 250 MB unzipped                                                                                                   | [Section 4](#4-the-250-mb-package-limit)                                |
| Build container            | 8 GB of memory                                                                                                    | [Section 5](#5-build-memory)                                            |
| Requests per instance      | one at a time                                                                                                     | A burst starts several instances                                        |

Netlify offers no Mumbai region, so functions run in Singapore. It also offers no provisioned or minimum instances, and reclaims an idle instance after roughly five minutes (both stated by Netlify support, September 2026).

## 2. The two ceilings

A request can be cut in two places. Follow what the visitor sees against what the function goes on doing.

```mermaid
sequenceDiagram
  accTitle: A request against the two ceilings
  accDescr: The edge forwards a request to the function. If a first byte arrives in time the response streams. If not, the visitor gets a 504 from the edge while the function keeps running and its writes still land, until the 60 second function limit ends it.
  participant B as Browser
  participant E as Netlify edge
  participant F as Server function
  participant D as Database
  B->>E: Request
  E->>F: Forward through middleware
  alt first byte in time
    F-->>E: Response starts streaming
    E-->>B: 200
  else no byte by about 26 s
    E-->>B: 504 Inactivity Timeout
    F->>D: Writes still happen
    Note over F: Ends at 60 s at the latest
  end
```

On the middleware path the visitor can instead see "the edge function timed out" at 37 to 38 s. That message usually means the middleware is waiting for the server function, not that the middleware is slow.

Rules that follow:

- **Keep a route handler under about 22 s of silence.** A 504 does not stop the function, so the caller records a failure while the write succeeds. `lib/api/request-budget.ts` holds the 22 s budget (`REQUEST_DEADLINE_MS`) that the booking routes cut lock waits and writes from.
- **Bound the work.** Take a batch with `?limit=N`, or use one set-based query instead of a loop of queries.
- **Longer work goes to a background function**, which is a standalone file, not a Next.js route. No Netlify setting moves either ceiling on our site.
- **A scheduled function always answers 200.** Netlify re-invokes one that answers 5xx, up to three attempts a few seconds apart (observed 17 September 2026), so every target would run again. `statusFor` in `cron-tick.mts` reports failures in the body and to Sentry instead ([why](../jobs/02-cron-and-reconciliation-reference.md#why-the-tick-answers-200-when-a-target-failed)).

## 3. Cold starts

A new instance boots before it runs any code of ours. Measured on production on 13 November 2026, with two bursts against the `probe-bare` and `probe-full` routes:

| Case                                                     | Boot before the handler | End to end, measured from outside India |
| -------------------------------------------------------- | ----------------------- | --------------------------------------- |
| Warm instance, code already loaded                       | none                    | 0.5 to 1.4 s                            |
| New instance, `probe-bare` (imports no application code) | 2.7 to 2.9 s            | 4.2 to 4.9 s                            |
| New instance, `probe-full` (the signed-in import graph)  | 6.4 to 7.1 s            | 7.8 to 8.7 s                            |
| Running instance, its first `probe-full` request         | not applicable          | 4.8 to 6.1 s                            |

- **A warm instance is warm only for the code it has loaded.** The last row had already served `probe-bare`. Warm requests had a median of 219 ms in the production logs of 12 September 2026. A warm request that queued behind others on one instance took 5.5 s: that is a queue, not a boot.
- **One page load is a burst.** With one request per instance, the parallel fetches of a single page can each start an instance on a quiet site.
- **The ticker is the only thing that keeps instances warm.** Its job routes authenticate with `CRON_SECRET`, so such an instance may still pay for the sign-in graph on its first signed-in request (estimate).
- **A slow boot is billed**, because compute is charged from the start of the instance to the response. In a twelve-hour sample on 17 September 2026, three cold invocations of fifty-two accounted for 63% of the billed duration.

Before Node starts, an idle unpublished permalink also spends 2.2 to 2.9 s creating the Lambda sandbox and fetching its 42 to 46 MB package; the published deploy spends about 0.7 s there (5 November 2026). The same day a webpack and a Turbopack deploy booted alike (2.9 to 3.7 s and 2.5 to 2.7 s), an observation across different commits and not a controlled test.

**The boot is CPU-bound** (measured 6 November 2026). A 1,024 MB function gets about 0.58 vCPU, and every cold instance had used 0.58 to 0.62 CPU-seconds per second of uptime when its handler started. Cold instances peaked at 124 to 135 MB of memory on `probe-bare` and 258 to 261 MB on `probe-full`, so memory is not the constraint.

What would shorten it:

| Lever                                  | Effect                                                                                                                            |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| More CPU, through more function memory | Module loading is single-threaded, so one core is the ceiling: a signed-in boot of about 3.5 to 4 s (estimate, not measured)      |
| A smaller sign-in import graph         | The graph costs about 4 s. Loading the email stack only when sending saved about 0.4 s; Better Auth, SSO and passkey are the bulk |
| Fewer server calls per page            | Fewer instances started per visitor **(planned)**                                                                                 |

### Why route preloading is off

**Enforced by** `__tests__/lib/next-config-preload.test.ts`: `experimental.preloadEntriesOnStart` and `experimental.appDocumentPreloading` are `false` in `next.config.mjs`, and `@novu/api` stays in `serverExternalPackages`.

`@netlify/plugin-nextjs` runs `NextNodeServer` with `minimalMode: false`, where Vercel uses `true`. With the Next.js 15 defaults, a new instance then loaded every route as it booted: 606 routes and 1,676,071 module require calls on the one thread. Even a route with no imports stood still for 24 to 26 s. When a dependency upgrade on 3 October 2026 pushed the preload to 496 to 512 MB of heap, every cold start on production failed with a 504. The running function has a 512 MB V8 old-space limit at 1,024 MB, and `NODE_OPTIONS` in `netlify.toml` applies to the build only.

| Measured 3 October 2026                  | Preload on (default)     | Preload off        |
| ---------------------------------------- | ------------------------ | ------------------ |
| Heap and resident memory at cold start   | 496 to 512 MB and 642 MB | 33 MB and 123 MB   |
| Local cold `probe-bare`, 512 MB heap     | out of memory            | 0.69 s             |
| Single cold `probe-bare`                 | 31.5 to 37.9 s, 504      | 1.33 s             |
| Single cold `/api/health`                | 31.5 to 38 s             | 1.71 s             |
| Twelve requests at once on new instances | all 29.5 to 37.9 s       | all 0.97 to 1.90 s |

Set both flags on any Next.js 15 app that runs under `next start`, in a container or on Lambda with 2 GB or less. Loading one route on its first request costs far less than loading all of them on every boot.

| Considered                                            | Why not                                                                                                         |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Raising the function to 2,048 MB while preload was on | Tried on 22 August 2026: eleven of twelve cold requests took 35.9 to 37.6 s, against 27.8 to 31.0 s at 1,024 MB |
| Creating SDK clients only on first use                | Kept as good practice; the stall did not move                                                                   |
| Moving the functions to a US region                   | About 200 ms for every database round trip to Mumbai                                                            |
| Keep-warm pings                                       | See below                                                                                                       |

Why the app stays on this host is on the [hosting page](./multi-platform-evaluation.md).

### Why there is no keep-warm pinger

**Enforced by** the same test, which fails if the `keep-warm.mts` function comes back. A ping bills like a real request, warms only as many instances as it sends requests, is lost at every deploy, and warms only the code its route loads: a light route does not help a signed-in visitor.

### Why the function memory is not raised

`netlify.toml` sets no function memory, so the handler runs at 1,024 MB. The August test above doubled the GB-hours and gained nothing, but it measured the preload stall. The boot is now CPU-bound and CPU scales with memory, so more memory is expected to help (ESTIMATE). Netlify's functions configuration page limits the setting to some billing plans, so check that the site's plan allows it first: on 13 November 2026 a deploy preview that set it ended in an error.

To try it, the setting is `[functions."___netlify-server-handler"] memory = 2048`, committed on a throwaway branch that is never merged. It applies per deploy, `[context.deploy-preview]` cannot scope it, and compute bills by memory times duration.

### How to measure a cold start

Send twelve requests at once to one route on a deploy permalink, and compare only new instances on the same route: each reply carries `instanceId`, `uptimeAtEntryMs`, `cpuAtEntry` and the largest event-loop gap. A fresh deploy is not idle when it turns ready, so wait 15 minutes. An idle wait does not guarantee a cold instance, and the published deploy also receives ticker traffic.

## 4. The 250 MB package limit

The server function holds every page and API route, and Lambda refuses a package over 250 MB unzipped. The package is what Next.js's file tracer finds. The `netlify.toml` keys `node_bundler`, `included_files` and `external_node_modules` are ignored for this function, so both controls live in `next.config.mjs`.

**`outputFileTracingExcludes`** removes what never runs at request time:

- server source maps (`.next/server/**/*.map`), which Sentry turns on and leaves behind;
- build tools: `typescript`, `esbuild`, `webpack` and its helpers, `terser`, `jest-worker`;
- `sharp` and `@img/*`, only on Netlify and Vercel, which optimise images on their own CDN. `__tests__/lib/next-config-sharp-exclusion.test.ts` guards this.

**`outputFileTracingIncludes`** adds what the tracer cannot see. It follows `import` and `require` only, so the four PDF routes name their files: the fonts read from `public/fonts/` (without them Hindi and Marathi names print as boxes), `react` for the JSX runtime loaded outside the bundler, and pdfkit's standard fonts.

Server-only SDKs stay in `serverExternalPackages`, so they are loaded from `node_modules` instead of being bundled into every route, and `optimizePackageImports` trims the large barrel imports.

## 5. Build memory

The build is `next build --turbopack` on an 8 GB container ([why Turbopack](../decisions/2026-11-05-turbopack-production-build-for-source-maps.md)). Builds die in two ways, and the fixes point in opposite directions.

| Signature in the build log                                              | What ran out                      | Direction                                       |
| ----------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------- |
| `Reached heap limit ... JavaScript heap out of memory` (exit 2)         | One Node process hit its heap cap | Raise the cap, or make that process load less   |
| `Killed`, exit 137, often during `Generating static pages`, no JS stack | The whole container               | Use less at once: fewer workers, pages and maps |

| Setting                                                     | Where             | Effect                                                                           |
| ----------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------------- |
| `NODE_OPTIONS=--max-old-space-size=6144`                    | `netlify.toml`    | Heap of the parent build process. Page workers ignore it                         |
| `cpus: 1`, `staticGenerationMaxConcurrency: 2`              | on Netlify        | One worker, two pages in flight, instead of four workers of eight                |
| `enablePrerenderSourceMaps: false`                          | on Netlify        | Prerender maps are not held in memory                                            |
| `turbopackSourceMaps: false`, Sentry `sourcemaps.disable`   | off production    | Saves about 2.5 GB on previews and the `dev` branch deploy                       |
| `widenClientFileUpload: false`                              | on Netlify        | Sentry does not load every client map at the end of the build                    |
| `eslint.ignoreDuringBuilds`, `typescript.ignoreBuildErrors` | on Netlify and CI | CI type-checks and lints the same commit. `STRICT_BUILD=true` turns them back on |

The build is slower for it, which is accepted. None of these changes how the site runs. Do not lower the heap to cure exit 137: a 4,096 MB cap made the compile die earlier.

The build also prerenders static pages against the live database, so it can fail on a schema that is not applied yet ([deploys](./netlify.md#deploys)).

## Where in code

- `next.config.mjs`: the preload flags, tracing excludes and includes, external packages, memory settings.
- `netlify.toml`: the build command and heap size.
- `netlify/functions/cron-tick.mts`: `statusFor`, the scheduled function's status.
- `lib/api/request-budget.ts`: the request deadline.
- `app/api/perf/probe-bare/route.ts`, `app/api/perf/probe-full/route.ts`: the cold-start probes.
- `__tests__/lib/next-config-preload.test.ts`, `__tests__/lib/next-config-sharp-exclusion.test.ts`.

## Deprecated & Superseded Approaches

- **The default route preload.** Replaced by the two flags above.
- **The keep-warm scheduled function.** Removed once preload was off.
- **A 2,048 MB override in `netlify.toml`.** Reverted; it did not touch the stall it was meant to fix.
- **The `___netlify-handler` and `___netlify-odb-handler` function names.** They belong to the old runtime and match nothing.
- **The stall explained as contention in Netlify's shared AWS pool.** Profiling showed it was the preload.
- **A webpack production build.** Its source maps did not fit the container.
