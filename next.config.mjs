import { withSentryConfig } from "@sentry/nextjs/config";
/** @type {import('next').NextConfig} */
const withBundleAnalyzer =
  process.env.ANALYZE === "true"
    ? (await import("@next/bundle-analyzer")).default({
        enabled: true,
        openAnalyzer: true,
      })
    : (config) => config;

/**
 * The app's own origin, resolved at BUILD time.
 *
 * `NEXT_PUBLIC_APP_URL` is set on Netlify with context `all`, pinned to
 * https://familiarisenow.com. Because `NEXT_PUBLIC_*` is inlined into the
 * client bundle, every deploy preview shipped a bundle whose auth client
 * called PRODUCTION's `/api/auth/*`. The browser blocked it on CORS, which is
 * the only reason previews failed loudly rather than quietly authenticating
 * against production and mutating real data.
 *
 * Netlify sets `CONTEXT` (production | deploy-preview | branch-deploy) and
 * `DEPLOY_PRIME_URL` (this deploy's own origin) on every build. Off
 * production we prefer the per-deploy URL, so a preview talks to itself.
 *
 * This has to happen here rather than as an env var: Netlify env values are
 * literal strings — it does NOT expand `$DEPLOY_PRIME_URL` inside a value —
 * and `NEXT_PUBLIC_*` is baked at build, so a runtime fallback would come too
 * late for the client bundle.
 */
const RESOLVED_APP_URL =
  process.env.CONTEXT && process.env.CONTEXT !== "production"
    ? (process.env.DEPLOY_PRIME_URL ?? process.env.NEXT_PUBLIC_APP_URL)
    : process.env.NEXT_PUBLIC_APP_URL;

/** The dev site and every preview: crawlers must not index them, whatever a page's own metadata says. */
const NOINDEX_DEPLOY =
  Boolean(process.env.CONTEXT) && process.env.CONTEXT !== "production";

/**
 * Opt-in type-check and lint inside Netlify's `next build`. See the `eslint` /
 * `typescript` keys below.
 */
const PDFKIT_FONT_FILES = [
  "./node_modules/pdfkit/package.json",
  "./node_modules/pdfkit/js/standard-fonts/**",
];

const STRICT_BUILD = process.env.STRICT_BUILD === "true";

/**
 * Set only by ci.yaml's Build job. Its separate `TypeScript & guards` and `Lint`
 * jobs already type-check and lint the same commit, and a PR build has no
 * business uploading source maps or cutting a Sentry release. Re-doing all of
 * that inside `next build` was what tipped the private-repo runner (~7 GB RAM)
 * over: the VM was killed at "Linting and checking validity of types".
 */
const CI_LEAN_BUILD = process.env.CI_LEAN_BUILD === "true";
const SKIP_BUILD_CHECKS =
  (process.env.NETLIFY === "true" || CI_LEAN_BUILD) && !STRICT_BUILD;

// Netlify previews, branch deploys and the lean build have nowhere to upload source maps.
const SKIP_SOURCE_MAPS =
  CI_LEAN_BUILD ||
  (process.env.NETLIFY === "true" && process.env.CONTEXT !== "production");

/**
 * CSP violations go straight to Sentry's security-report endpoint, derived
 * from their own DSN, `CSP_REPORT_DSN` (`https://<key>@<host>/<project>` →
 * `https://<host>/api/<project>/security/?sentry_key=<key>`). Without it
 * the policy carries no report directive; the app's own DSN is never used.
 */
function sentryCspReportUrl() {
  const dsn = process.env.CSP_REPORT_DSN;
  if (!dsn) return undefined;
  try {
    const { username: key, host, pathname } = new URL(dsn);
    const project = pathname.replace(/^\/+/, "");
    if (!key || !project) return undefined;
    const params = new URLSearchParams({ sentry_key: key });
    if (process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT) {
      params.set(
        "sentry_environment",
        process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT,
      );
    }
    return `https://${host}/api/${project}/security/?${params}`;
  } catch {
    return undefined;
  }
}
const CSP_ENFORCE = process.env.ENABLE_CSP_ENFORCE === "true";

// Browsers post violations straight to Sentry, bypassing every SDK hook, and
// each report is a billable event on a 5,000/month error quota. A report-only
// policy would spend it on noise, so reports are sent only once enforced, on a
// key of their own that can be switched off in Sentry without a deploy.
const CSP_REPORT_URL = CSP_ENFORCE ? sentryCspReportUrl() : undefined;
const CSP_REPORT_GROUP = "csp-endpoint";

/**
 * Content Security Policy.
 *
 * Report-only at launch: a drifted allow-list entry would otherwise break
 * Razorpay checkout or Stream calls for everyone at once. Report-only builds
 * send no reports (see CSP_REPORT_URL); watch the browser console on a deploy
 * preview, then set `ENABLE_CSP_ENFORCE=true` and redeploy (read at build time).
 *
 * Allow-list rationale
 * --------------------
 *   - `script-src` includes Razorpay's checkout CDN +
 *     Stream.io + Sentry + Supabase + 'unsafe-inline'/'unsafe-eval'
 *     (Next.js still emits inline runtime chunks; Next 15 hashing
 *     lands in 16).
 *   - `connect-src` opens WSS for Stream + HTTPS for the payment
 *     gateway + Sentry. Resend and Upstash are called by the server only. Anything new must be
 *     added here AND in the matching client.
 *   - `frame-src` allows Razorpay's checkout iframes; Razorpay
 *     serves the live checkout iframe from `api.razorpay.com`, not just
 *     `checkout.razorpay.com` (report-only violation on a real checkout).
 *   - `lumberjack.razorpay.com` in `connect-src` is where Razorpay's
 *     checkout script posts its own logs from our page.
 *   - `challenges.cloudflare.com` in `script-src` and `frame-src` is the
 *     Turnstile widget on the auth forms; it talks to Cloudflare from inside
 *     its iframe, so `connect-src` needs nothing.
 *   - `media-src` is the load-bearing entry for Stream call audio /
 *     video / recording playback.
 *
 * `'unsafe-eval'` in `script-src` stays, and is not a pending cleanup. The
 * Stream background-filter / noise-cancellation add-ons are WASM builds
 * that `eval` their loader, and the worker-src note below is the companion
 * half of that same constraint. Removing it would break those add-ons the
 * day they are switched on, and until then it buys nothing that
 * `script-src` does not already permit via `'unsafe-inline'`.
 *
 * Added without a compatibility cost
 * ---------------------------------
 * `object-src 'none'`, `base-uri 'self'` and `form-action 'self'` are the
 * three directives that were simply absent, and all three are absent-by-
 * accident rather than by decision — each is an explicit deny/allow that
 * a real allow-list should have stated. None of them can break a
 * functioning page here: the app ships no <object>/<embed>, no <base>, and
 * every form action is same-origin (which is the point — `form-action`
 * is the directive that makes an injected credential-stealing form
 * structurally impossible). Each rationale is inline at its entry below.
 *
 * Stream.io does NOT run on getstream.io at runtime
 * -------------------------------------------------
 * `getstream.io` is the marketing/docs domain. The SDKs actually talk to
 * three separate domains, none of which `*.getstream.io` matches, so every
 * dashboard load was filing violation reports:
 *
 *   - `*.stream-io-api.com`   REST + the chat/video websockets
 *                             (`wss://video.stream-io-api.com`)
 *   - `*.stream-io-video.com` the edge-latency hint (`hint.…`) the client
 *                             fetches BEFORE a call to pick an SFU, then the
 *                             SFU edge itself
 *   - `*.stream-io-cdn.com`   recordings and chat attachments
 *
 * Confirmed against a real network log on a deploy preview, not inferred from
 * docs. `*.getstream.io` stays because Stream still serves some static assets
 * there and removing it is a separate, unobserved risk.
 *
 * Not added, deliberately: `worker-src`. Nothing in this app constructs a
 * Worker and the Stream background-filter/noise-cancellation add-ons (the
 * things that would need `blob:` workers and `wasm-unsafe-eval`) are not
 * installed. If those are ever enabled, this is the directive that will break
 * first, and `default-src 'self'` is what it will fall back to.
 */
const CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://checkout.razorpay.com https://*.sentry.io https://*.getstream.io https://*.supabase.co https://challenges.cloudflare.com",
  "connect-src 'self' https://*.getstream.io wss://*.getstream.io https://*.stream-io-api.com wss://*.stream-io-api.com https://*.stream-io-video.com wss://*.stream-io-video.com https://*.stream-io-cdn.com https://*.supabase.co https://*.r2.cloudflarestorage.com https://api.razorpay.com https://lumberjack.razorpay.com https://*.sentry.io https://*.novu.co wss://*.novu.co",
  "img-src 'self' data: https: blob:",
  "media-src 'self' blob: https://*.getstream.io https://*.stream-io-cdn.com https://*.stream-io-api.com https://*.supabase.co https://*.r2.cloudflarestorage.com",
  "style-src 'self' 'unsafe-inline'",
  "frame-src 'self' blob: https://*.supabase.co https://checkout.razorpay.com https://api.razorpay.com https://app.netlify.com https://challenges.cloudflare.com",
  "font-src 'self' data:",
  // Defense-in-depth alongside X-Frame-Options below: modern browsers enforce
  // frame-ancestors and ignore X-Frame-Options, legacy browsers do the reverse.
  "frame-ancestors 'none'",
  // No <object>/<embed> anywhere in this app, and none of the allow-listed
  // origins serve plugin content. `'none'` is a real control here: without
  // object-src a plugin document inherits `default-src 'self'`, which still
  // permits same-origin plugin content — and the classic payload for it is
  // Flash-era, but the directive also covers <embed> and legacy <object>
  // data: documents. Zero compatibility cost: the payment iframes are
  // <iframe> (frame-src above), not <object>.
  "object-src 'none'",
  // Stops an injected <base href> from re-pointing every relative URL on the
  // page — including form targets and lazy-loaded chunks — at an attacker's
  // origin. `default-src 'self'` does NOT cover this: base-uri is one of the
  // directives that does not fall back to default-src. Every route in this app
  // uses absolute or root-relative URLs, so nothing here depends on a <base>.
  "base-uri 'self'",
  // Where a form without an explicit action may submit. `form-action` is also
  // NOT covered by default-src. The auth surface is the reason this is not
  // merely theoretical: the sign-in and SSO forms post to same-origin
  // /api/auth/*, so 'self' permits every one of them, and the directive
  // forecloses an injected form exfiltrating credentials to a third party.
  "form-action 'self'",
  // Both delivery mechanisms: report-uri is deprecated but is all some
  // browsers implement; report-to is bound by the Reporting-Endpoints header.
  ...(CSP_REPORT_URL
    ? [`report-uri ${CSP_REPORT_URL}`, `report-to ${CSP_REPORT_GROUP}`]
    : []),
].join("; ");

const CSP_HEADER_KEY = CSP_ENFORCE
  ? "Content-Security-Policy"
  : "Content-Security-Policy-Report-Only";

/** @type {Array<{ key: string; value: string }>} */
const securityHeaders = [
  // Prevent the page from being embedded in an iframe (clickjacking)
  { key: "X-Frame-Options", value: "DENY" },
  // Prevent browsers from MIME-sniffing a response away from the declared content-type
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Disable DNS prefetching to reduce information leakage
  { key: "X-DNS-Prefetch-Control", value: "off" },
  // Only send origin when navigating to same origin; send nothing for cross-origin
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Restrict access to browser features not used by this app. camera +
  // microphone stay `self` for Stream.io call surfaces; payment is locked
  // to none because Razorpay does its own iframe-scoped grant.
  {
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(self), geolocation=(), payment=()",
  },
  // HSTS: force HTTPS for two years + preload-list eligibility. Safe to
  // ship — Netlify + Vercel both serve all production traffic over TLS.
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  { key: CSP_HEADER_KEY, value: CSP_DIRECTIVES },
  ...(CSP_REPORT_URL
    ? [
        {
          key: "Reporting-Endpoints",
          value: `${CSP_REPORT_GROUP}="${CSP_REPORT_URL}"`,
        },
      ]
    : []),
];

const nextConfig = {
  // Drop the `X-Powered-By: Next.js` fingerprinting header.
  poweredByHeader: false,
  // Origin-dependent values are recomputed per deploy context — see
  // RESOLVED_APP_URL above. Listing them here overrides whatever the Netlify
  // dashboard injected, for the build only.
  env: {
    ...(RESOLVED_APP_URL
      ? {
          NEXT_PUBLIC_APP_URL: RESOLVED_APP_URL,
          BETTER_AUTH_URL: RESOLVED_APP_URL,
          // BetterAuth rejects any Origin not on this list. A preview must
          // trust its own origin or every auth call 403s.
          BETTER_AUTH_TRUSTED_ORIGINS: [
            ...new Set(
              [
                ...(process.env.BETTER_AUTH_TRUSTED_ORIGINS?.split(",") ?? []),
                RESOLVED_APP_URL,
              ]
                .map((s) => s.trim())
                .filter(Boolean),
            ),
          ].join(","),
        }
      : {}),
    // #1086 — previews now report to the SAME Sentry project as production, so
    // the branch is what makes their noise filterable. Baked at build for the
    // same reason as the URLs above: NEXT_PUBLIC_* is inlined into the client
    // bundle, and Netlify's BRANCH only exists on the build machine.
    ...(process.env.BRANCH
      ? { NEXT_PUBLIC_SENTRY_BRANCH: process.env.BRANCH }
      : {}),
    // Netlify sets NETLIFY only on the build machine, so runtime checks
    // (lease cap, pool guard) need it inlined here.
    ...(process.env.NETLIFY ? { NETLIFY: process.env.NETLIFY } : {}),
    // The deployed commit (Netlify COMMIT_REF, else Vercel's), inlined at build for the jobs probe and digest.
    ...((process.env.COMMIT_REF ?? process.env.VERCEL_GIT_COMMIT_SHA)
      ? {
          BUILD_SHA:
            process.env.COMMIT_REF ?? process.env.VERCEL_GIT_COMMIT_SHA,
        }
      : {}),
  },
  // Skipped on Netlify by default: with them on, the deploy preview was killed
  // (exit 137) at "Linting and checking validity of types" on the 6144 MB
  // heap. CI type-checks and lints every PR and every push to dev/staging/prod
  // instead. STRICT_BUILD=true turns them back on for a Netlify build. CI's own
  // Build job skips them too (CI_LEAN_BUILD) — the dedicated jobs cover them.
  eslint: {
    ignoreDuringBuilds: SKIP_BUILD_CHECKS,
  },
  typescript: {
    ignoreBuildErrors: SKIP_BUILD_CHECKS,
  },
  // Reduce Webpack memory usage during builds (Next.js 15+, low-risk experimental)
  experimental: {
    // #1795 — Netlify deploy-preview OOM'd (exit 137, Killed at static page
    // 166/334) with the heap already capped at 6144 MB inside the 8 GB
    // container, so prerender-worker RSS — not heap — is the constraint (same
    // lesson as #1792's widenClientFileUpload). Default concurrency is 8
    // workers × DB-touching prerenders; halving it on Netlify halves peak
    // RSS at the cost of a slower static phase. CI/dev keep the default.
    // Netlify-only survival tuning (exit 137, 8 GB container). NONE of this
    // affects the shipped site's speed — it only changes how many pages the
    // build cooks at once. Minimum parallelism: 1 worker × 2 pages in flight
    // (from 4×8=32). Builds get much slower; that is explicitly accepted.
    // If Netlify's build time limit ever binds, raise maxConcurrency first.
    ...(process.env.NETLIFY === "true"
      ? {
          staticGenerationMaxConcurrency: 2,
          // Prerender source maps are held in memory through the static
          // phase; Netlify trades them for survival (Next memory guide),
          // CI/dev keep them for prerender stack-trace quality.
          enablePrerenderSourceMaps: false,
          // Bounds the jest-worker pools for BOTH compile and static
          // generation (build/index.js getNumberOfWorkers). Default is 4.
          cpus: 1,
        }
      : {}),
    webpackMemoryOptimizations: true,
    // Turbopack builds server source maps even when none are uploaded, at about 2.5 GB of
    // build memory, so Sentry's `sourcemaps.disable` alone does not save it.
    ...(SKIP_SOURCE_MAPS ? { turbopackSourceMaps: false } : {}),
    // Disables NextNodeServer's cold-start `unstable_preloadEntries()` and
    // `preloadAppDocument()` loops (`next/dist/server/next-server.js`).
    //
    // Why this is critical on Netlify (`___netlify-server-handler`):
    // - Unlike Vercel (`minimalMode: true`, which skips `unstable_preloadEntries`),
    //   `@netlify/plugin-nextjs` instantiates `NextNodeServer` with
    //   `minimalMode: false`.
    // - With Next 15's default `preloadEntriesOnStart: true`, every cold Lambda
    //   instance eagerly calls `loadComponents()` across all 606 routes
    //   (1.67M `webpackRequire` calls) before/during the first request.
    // - That eager preload caused both the #1124 ~24–32s cold-start event-loop
    //   stall (even on zero-import `/api/perf/probe-bare`) and — once the
    //   dependency upgrade in #1948 pushed peak preload heap past Node 22's
    //   512 MB V8 old-space limit on 1024 MB Lambda containers — fatal V8 GC
    //   thrashing / OOM (`504 Inactivity Timeout` on 100% of requests).
    // - With both flags `false`, routes load on demand: cold-start `/api/perf/probe-bare`
    //   completes in ~690ms at 33 MB heap (123 MB RSS) instead of ~20–34s at
    //   512+ MB heap (642 MB RSS).
    preloadEntriesOnStart: false,
    appDocumentPreloading: false,
    // Only packages Next does NOT already optimize by default. Its built-in
    // list covers lucide-react, recharts and date-fns among others, so listing
    // those was inert config that read as if it were doing something.
    // https://nextjs.org/docs/app/api-reference/config/next-config-js/optimizePackageImports
    optimizePackageImports: [
      "framer-motion",
      "@stream-io/video-react-sdk",
      "stream-chat-react",
      // Imported by components/notifications/NotificationInbox.tsx and not in
      // the default list.
      "@novu/nextjs",
    ],
    // Next 15 defaults page segments to 0, which refetches RSC on every nav; this lets the client router cache hold payloads ~30s between navs.
    staleTimes: { dynamic: 30, static: 180 },
  },

  // `transpilePackages: ["date-fns"]` was removed 2026-09-24: date-fns is 4.1.0
  // with a proper exports map, and Next 15 already carries it in the default
  // optimizePackageImports list — transpiling only re-processed what the
  // bundler handles natively. Proven with a full local `next build` after
  // removal: compile + 284/284 static pages green. Restore if a future major
  // changes that. (date-fns-tz was never listed here and is unaffected.)

  // #1244 — the OpenNext server-handler function blew past Netlify's hard
  // 250MB per-function cap. The file tracer was pulling the entire BUILD
  // toolchain into every deployment (typescript, esbuild binaries, webpack +
  // its graph, terser): none of it is loadable at request time. Excluding it
  // sheds ~40MB with zero runtime surface.
  outputFileTracingExcludes: {
    "*": [
      "node_modules/typescript/**",
      "node_modules/@esbuild/**",
      "node_modules/esbuild/**",
      "node_modules/webpack/**",
      "node_modules/webpack-sources/**",
      "node_modules/watchpack/**",
      "node_modules/tapable/**",
      "node_modules/@xtuc/**",
      "node_modules/enhanced-resolve/**",
      "node_modules/terser/**",
      "node_modules/terser-webpack-plugin/**",
      "node_modules/schema-utils/**",
      "node_modules/jest-worker/**",
      // #1527 — server maps kept the handler at the 250MB Lambda cap. Sentry
      // turns them on and never deletes them; nothing reads them at runtime
      // (no --enable-source-maps). They stay in .next/server for the upload.
      ".next/server/**/*.map",
      // Only Next's optimizer imports sharp, and these hosts serve
      // /_next/image from their own image CDN; other hosts keep it.
      ...(process.env.NETLIFY === "true" || process.env.VERCEL === "1"
        ? ["node_modules/sharp/**", "node_modules/@img/**"]
        : []),
    ],
  },

  // #1365 — the consumer invoice and credit-note PDFs register a Devanagari
  // face from `public/fonts/`. The tracer follows imports, and a font read at
  // render time through `path.join(process.cwd(), …)` is invisible to it, so
  // the file would be absent from the deployed function and every Hindi or
  // Marathi buyer name would render as boxes. Name the routes explicitly.
  //
  // #1468 — the same blind spot applies to `react/jsx-runtime`. The statutory
  // documents create their elements through it deliberately outside the
  // bundler (lib/pdf/react-runtime/jsx-runtime.ts), which the tracer cannot
  // see, and the only traced import of `react` is the reconciler's, which
  // reaches the package root rather than that entrypoint. Ship the package.
  //
  // pdfkit@0.20.1 loads font metrics via `createRequire()('#standard-fonts/*')`,
  // a package `imports` subpath the tracer cannot follow; ship those files.
  outputFileTracingIncludes: {
    "/api/payments/[paymentId]/invoice/pdf": [
      "./public/fonts/**",
      "./node_modules/react/**",
      ...PDFKIT_FONT_FILES,
    ],
    "/api/payments/[paymentId]/credit-note/[creditNoteId]/pdf": [
      "./public/fonts/**",
      "./node_modules/react/**",
      ...PDFKIT_FONT_FILES,
    ],
    "/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pdf": [
      "./public/fonts/**",
      "./node_modules/react/**",
      ...PDFKIT_FONT_FILES,
    ],
    "/api/organizations/[orgId]/billing-account/credit-notes/[creditNoteId]/pdf":
      ["./public/fonts/**", "./node_modules/react/**", ...PDFKIT_FONT_FILES],
  },

  // Prevent pg (node-postgres) and related packages from being bundled into client-side code
  // These are server-only dependencies used by @prisma/adapter-pg.
  //
  // NOTE: `@react-pdf/renderer` is intentionally NOT listed here — it is
  // already in Next's own built-in external list, so listing it was a no-op
  // (lib/pdf keeps resolving its JSX runtime past the bundler, #1468).
  serverExternalPackages: [
    "pg",
    "@prisma/adapter-pg",
    "pg-pool",
    "pg-connection-string",
    "razorpay",
    "resend",
    "bcrypt",
    "@stream-io/node-sdk",
    "@novu/api",
  ],

  images: {
    formats: ["image/avif", "image/webp"],
    remotePatterns: [
      {
        hostname: "lh3.googleusercontent.com",
      },
      {
        hostname: "*.supabase.co",
      },
      {
        hostname: "avatars.githubusercontent.com",
      },
      {
        hostname: "media.licdn.com",
      },
      {
        hostname: "upload.wikimedia.org",
      },
      {
        hostname: "img.logo.dev",
      },
      {
        hostname: "cdn.jsdelivr.net",
      },
      // Dev/placeholder image hosts are never reachable from a production build.
      ...(process.env.NODE_ENV === "production"
        ? []
        : [
            {
              hostname: "picsum.photos",
            },
            {
              hostname: "fastly.picsum.photos",
            },
            {
              hostname: "images.unsplash.com",
            },
            {
              hostname: "plus.unsplash.com",
            },
          ]),
    ],
  },

  // The bundle-size framing this carried as a bare `true` was wrong, and it cost
  // two investigations. SWC applies this transform to the SERVER layer as well as
  // the client — Next offers no client-only scoping (vercel/next.js#48410 is
  // unresolved) — so `true` deleted every one of ~1,110 server-side diagnostics
  // from the deployed function. Proven, not inferred: a console.warn at Prisma
  // client construction produced ZERO log lines on preview 1118 across two
  // confirmed module loads, while third-party output in the same window survived
  // (node_modules is not compiled by SWC). #1122.
  //
  // `error` and `warn` are the levels a deliberate diagnostic uses, so they stay.
  // `log` is the chatty one and keeps being stripped, which is the whole of the
  // bundle saving the original comment was after. Note this cannot be recovered
  // with Sentry's consoleLoggingIntegration: that patches globalThis.console at
  // runtime, and this deletes the call expressions at compile time.
  //
  // HOUSE RULE (#1127): Because server-side `console.error` / `console.warn`
  // output reaches Netlify function logs directly WITHOUT passing through
  // Sentry's `beforeSend` / `beforeSendLog` PII scrubber, NEVER pass raw
  // request bodies, full Prisma error objects (`err.meta`), session/user
  // records, or raw emails/phones/payment IDs to `console.*`. Structured
  // operational logs must go through `reportSentryError` or `Sentry.logger.*`.
  compiler: {
    removeConsole:
      process.env.NODE_ENV === "production"
        ? { exclude: ["error", "warn"] }
        : false,
  },

  async redirects() {
    return [
      {
        source: "/use-cases/mentorship",
        destination: "/mentorship",
        permanent: true,
      },
      // Old bookmarks named the inner view `tab`, which is `show` now; these come first.
      ...[
        ["recordings", "all", "appointments?tab=recordings&show=all"],
        [
          "newsletter",
          "subscribers",
          "announcements?tab=newsletter&show=subscribers",
        ],
      ].map(([from, tab, to]) => ({
        source: `/dashboard/:tree(admin|staff)/${from}`,
        has: [{ type: "query", key: "tab", value: tab }],
        destination: `/dashboard/:tree/${to}`,
        permanent: false,
      })),
      // Back-office pages that are now a tab of, or a page under, another one.
      // Query strings carry over.
      ...[
        ["recordings", "appointments?tab=recordings"],
        ["newsletter", "announcements?tab=newsletter"],
        ["video-config", "maintenance?tab=calls"],
        ["metrics", "support/figures"],
      ].map(([from, to]) => ({
        source: `/dashboard/:tree(admin|staff)/${from}`,
        destination: `/dashboard/:tree/${to}`,
        permanent: false,
      })),
      // Data permissions is a tab of the Activity log. Query strings carry over.
      {
        source: "/dashboard/organization/:orgId/consent",
        destination: "/dashboard/organization/:orgId/audit/consent",
        permanent: true,
      },
    ];
  },

  async headers() {
    const inlinePreviewHeaders = [
      { key: "X-Frame-Options", value: "SAMEORIGIN" },
      {
        key: CSP_HEADER_KEY,
        value: CSP_DIRECTIVES.replace(
          "frame-ancestors 'none'",
          "frame-ancestors 'self'",
        ).replace("object-src 'none'", "object-src 'self'"),
      },
    ];
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
      ...(NOINDEX_DEPLOY
        ? [
            {
              source: "/(.*)",
              headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
            },
          ]
        : []),
      {
        source:
          "/api/appointments/:appointmentId/documents/:documentId/download",
        headers: inlinePreviewHeaders,
      },
      {
        source: "/api/plans/materials/:materialId/download",
        headers: inlinePreviewHeaders,
      },
      {
        source: "/avif/(.*)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      {
        source: "/fonts/(.*)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
    ];
  },
};

export default withSentryConfig(withBundleAnalyzer(nextConfig), {
  // For all available options, see:
  // https://www.npmjs.com/package/@sentry/webpack-plugin#options

  // Deployment-specific, read from the environment with the values this repo
  // has always used as the default. A self-hosted Sentry or a second org in a
  // different workspace changes these; compiling them in would mean a code
  // change per environment. The same two names are read at runtime by
  // `lib/observability/sentry-issues.ts`, so pointing the app at a different
  // workspace is one env change rather than two that can disagree.
  org: process.env.SENTRY_ORG || "practitionist",

  project: process.env.SENTRY_PROJECT || "familiarise_web",

  // Only print logs for uploading source maps in CI
  silent: !process.env.CI,

  // #900 — the build/deploy must NOT fail because the Sentry source-map upload
  // failed (e.g. an expired/invalid SENTRY_AUTH_TOKEN on Netlify). With an
  // errorHandler the Sentry plugin logs and CONTINUES instead of exiting
  // non-zero; source maps just won't upload until the token is rotated, but the
  // build always succeeds. (next build succeeds locally — the upload only runs
  // where the token is set, so this surfaced as a Netlify-only build failure.)
  errorHandler: (err) => {
    console.warn(
      "[sentry] source-map upload step failed (non-fatal):",
      err?.message ?? err,
    );
  },

  // For all available options, see:
  // https://docs.sentry.io/platforms/javascript/guides/nextjs/manual-setup/

  // Upload a larger set of source maps for prettier stack traces (increases build time)
  // #1792 — off on Netlify: the 2026-09-21 build OOM'd (exit 137, Killed at
  // static page 211/282) with heap already at the 8 GB container ceiling, so
  // container RSS — not heap — is the constraint. The widened client upload
  // holds the full client source-map set in memory during the finalize phase;
  // CI/dev keeps it for stack-trace quality, Netlify skips it for survival.
  sourcemaps: {
    disable: SKIP_SOURCE_MAPS,
  },
  widenClientFileUpload: process.env.NETLIFY !== "true" && !CI_LEAN_BUILD,
  // A CI PR build is never deployed, so it must not create or finalize a
  // Sentry release (it was doing so — and failing — on every PR run).
  ...(CI_LEAN_BUILD ? { release: { create: false, finalize: false } } : {}),

  webpack: {
    treeshake: {
      removeDebugLogging: true,
    },
  },
});
