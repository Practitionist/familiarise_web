# Familiarise Web — Agent Rules

> Canonical instructions for every AI coding agent. Each `CLAUDE.md` is only `@AGENTS.md` (an import of the `AGENTS.md` beside it); never put content in a `CLAUDE.md`.
> Directory rules live in nested `AGENTS.md` files (`lib/cron/`, `lib/payments/`, `lib/booking/`, `prisma/`, `docs/`). Read the nearest one before editing there; Claude Code loads it when it first reads a file in that directory.
> Domain playbooks are skills under `.claude/skills/<domain>/SKILL.md`, read on demand. **This root file overrides any conflicting style or wrapper convention in `.claude/`.**

## 1. Anti-Over-Engineering Rules (Strictly Enforced)

1. **No 3-Layer Cron/Script Wrappers**: a background job has **one** implementation function registered in `lib/cron/cleanup-registry.ts`. Never add parallel `scripts/<domain>/<job>.ts`, `jobs/<domain>/<job>.ts` or `app/api/cleanup/<job>/route.ts` files, or new `GITHUB_OUTPUT` wrappers. Details: `lib/cron/AGENTS.md`.
2. **No Speculative Abstractions, Flags, or State Machines**:
   - Do not add feature flags, env-var tuning knobs, fallback dual-reads, or multi-step state machines unless required by an active user flow today.
   - Delete dead code and unused exports outright; never keep `@deprecated` re-exports or "back-compat" shims for internal callers.
3. **No JS Reconcilers for Postgres-Enforced Invariants**: before writing a reconciliation check or runtime assertion, read `prisma/AGENTS.md` and the constraints and triggers in `prisma/migrations/`. Only reconcile across external vendor boundaries (Razorpay, Stream, Resend, Supabase Storage). Booking-overlap limits, which also bind `lib/appointments/` and `utils/scheduling-engine/`: `lib/booking/AGENTS.md`.
4. **No Dual Schedulers by Default**: every scheduled job runs on the one ticker, gated by `ops:active_cron_platform`; no second scheduler and no GitHub Actions schedule for a registry job. Details, which also bind `app/api/cleanup/`, `app/api/admin/system-jobs/` and `netlify/functions/`: `lib/cron/AGENTS.md`.
5. **No Ticket-Number Archaeology in Code Comments**:
   - **NEVER** write multi-paragraph docblocks or inline comments citing historical PR/issue numbers (`#1234`, `FIX #568`, `P1-W02a`, `owner decision Q3`) or narrating what old deleted code used to do. The release run of `ci.yaml` (`scripts/ci/check-comment-archaeology.ts`) fails comment lines added since `prod` that cite a ticket number, a planning id or "owner decision"; narrated history is caught in review, not by CI.
   - Comments must state **only** the current invariant or non-obvious runtime constraint in 1–2 concise lines. Git blame owns history. One exception: a complicated integration file (a vendor webhook, Stream, SSO, the ticker) may open with up to 8 lines saying what it does, what must never break and which docs page explains it.

## 2. Core Runtime, Database & Multi-Host Portability Invariants

1. **Pool Size Follows the Runtime (Never Global Prisma Reads Inside `$transaction`)**:
   - `lib/db/pool-size.ts` derives the `pg` pool size at module load and throws on a value outside the host's range, never clamping: Netlify (`onNetlify()`) is exactly 1, so `PG_POOL_MAX` there is redundant; Vercel (`VERCEL === "1"`, pool attached with `attachDatabasePool`, 5 s idle) and containers (`K_SERVICE` / `FLY_APP_NAME`) default to 5 with an override of 2–10; any other production host must set `PG_POOL_MAX` (1–10) or fails closed. Every host uses the one `DATABASE_URL` on the 6543 transaction pooler. Decision: `docs/decisions/2026-12-08-pg-pool-runtime-contract.md`.
   - Inside `prisma.$transaction(async (tx) => ...)`, **every** helper call must receive and query `tx`, never the global `prisma` client. First for correctness: a global-client query runs on another connection outside the transaction, so it cannot see the transaction's uncommitted writes and is not rolled back with it. Then for liveness: it needs a second connection, which at pool 1 never frees, so it fails at the 3 s connect timeout; at pool N the same happens once N such transactions run at once, so a larger pool only hides the bug until load.
2. **Money & State Transitions**:
   - All money columns are `BigInt` paise in Postgres (mapped to `number` at the Prisma client boundary in `lib/prisma.ts`). Settlement is INR-only.
   - Every status transition on `Payment`, `Appointment`, `Refund`, or `Payout` must use conditional `updateMany` with the expected prior status in `WHERE` (CAS-in-WHERE), never read-then-update. Payment confirmation rules: `lib/payments/AGENTS.md`.
3. **Schema Discipline (`prisma/schema.prisma` + `prisma/migrations/`)**:
   - Every schema change, including a CHECK, trigger, partial index, view or SQL function, is a new migration folder in the same pull request as the code, reviewed with it. Write it against a LOCAL database with `npm run db:migrate:dev` (it refuses any other URL); never edit an applied migration.
   - Two Supabase projects: `familiarise-dev` (local `.env`, previews, the `dev` branch deploy, CI) and `familiarise-prod` (production). A merged migration reaches each only through `.github/workflows/db-migrate.yml`: every push to `dev`, then `prod`, starts it, it asks for approval only when `prisma/migrations` changed since the last migrated commit, and it applies nothing until the owner approves it in that database's environment; a `_contract` folder runs only from a hand-started run that names it. **Never** run `prisma db push`, `migrate dev` or `migrate deploy` against either project, or the database-writing `npm run db:*` scripts; the owner runs the seed.
   - Run `npx prisma generate` after editing `prisma/schema.prisma`. Everything else: `prisma/AGENTS.md`.
   - Supabase MCP: reads run freely, several batched into one `execute_sql` call. On familiarise-dev, data writes (`INSERT`, `UPDATE`, `DELETE`, `MERGE`) also run without a prompt; DDL there, and every write on familiarise-prod, another project or a call with no `project_id`, needs the owner's approval in the session, shown by the prompt from `.claude/hooks/supabase-sql-gate.ts` (bypass-permissions mode blocks it instead). MCP DDL is only for an owner-approved emergency, written as a migration in the same pull request.
4. **Locking (`Postgres` vs `Upstash Redis`)**:
   - Cron mutual exclusion (`withCronLock` in `lib/cron/with-cron-lock.ts`) is backed by Postgres (`SystemJobExecution` lease). Do not add Redis locks for cron jobs.
   - Upstash Redis (`lib/redis.ts`, `lib/rate-limit.ts`, `utils/appointmentlock.ts`) is used only for request rate limiting, maintenance-mode / `ops:active_cron_platform` edge state, and short-lived interactive checkout/payout mutexes. It may also hold short-lived state of a live meeting room (questions, room chat, who is on stage) that expires by itself and never decides a right.
5. **Dual-Boot Multi-Host Portability (`Platform X <-> Hot-Standby Netlify`)**:
   - Keep `netlify.toml` and `netlify/functions/cron-tick.mts` intact alongside any container (`Dockerfile`) or platform (`vercel.json`) config so every `prod`/`dev` SHA builds cleanly on both active compute and hot-standby Netlify (`< 90s` failback; see `docs/deployment/README.md`).
   - Resolve the client IP once in edge middleware by runtime (the rightmost `x-forwarded-for` hop on Netlify's edge and generic proxies, `x-vercel-forwarded-for` **only** when `process.env.VERCEL === "1"`, `fly-client-ip` **only** on Fly) and stamp it as `x-familiarise-client-ip`; route handlers, Better Auth and the sign-in throttle trust **only** that middleware-stamped header (`lib/request-ip.ts`), so every path that reads the IP must stay inside the middleware matcher. Netlify sets `NETLIFY` on the build machine only, so `next.config.mjs` inlines it and runtime code must read it as a literal `process.env.NETLIFY`. Include standard `Vary: Cookie` alongside `Netlify-Vary` on public cookie-aware routes; exclude `sharp`/`@img` in `next.config.mjs` **only** on `NETLIFY === "true" || VERCEL === "1"`; and use direct Supabase Storage presigned URLs (`createSignedUploadUrl`) for any binary upload or download `> 4 MB`.
6. **One Statement per Nested Read (Join Loading)**:
   - Every statement crosses from the Singapore functions to the Mumbai database (about 63 ms). A request-path Prisma read with three or more relation levels, or any `_count`, passes `relationLoadStrategy: "join"`, and a nested list read by index (`[0]`) has an explicit `orderBy`. **New or edited reads follow this in the same PR**: `__tests__/schema/join-loading-ratchet.test.ts` fails on a new unjoined read, and an intentional exclusion carries `// join-loading: allow <reason>` directly above the read (a stale or reasonless allow comment also fails, so converting a read means deleting its comment). Details and the per-batch log: `docs/performance/06-database-round-trips-and-join-loading.md`.
7. **Row Ids Are UUIDv7**: mint a row id with `newId()` (`lib/ids/new-id.ts`) or, in raw SQL, `uuidv7()`; `crypto.randomUUID()` only for a secret, token, nonce or idempotency key, listed in `scripts/ci/check-uuid-v4-mints.ts`.

## 3. Cloudtop Worktree & Dependency Hygiene

1. **Own `node_modules` per Worktree**:
   - Create and remove worktrees with `scripts/dev/worktree.sh add <branch> [base]` and `remove <name>`: each gets its own copy of the main checkout's `node_modules` (hard links on Linux, clones on macOS) and its own `.prisma`, so `npx prisma generate` there touches no other. Never symlink `node_modules`. A hard-linked tree must never be written in place: a branch that changes `package.json` or the lockfile deletes its `node_modules` and runs `npm ci` in that worktree.
   - Run `tsc`, a wide `vitest` run and other heavy commands through `scripts/dev/heavy.sh --mem <MB> -- <command>`, which queues them against this machine's memory; `scripts/dev/heavy.sh --machine` prints its size. The two check scripts queue their own steps.
2. **Minimum Patched Versions**:
   - Never downgrade `next` (`>= 15.5.27`) or `sharp` (`>= 0.35.5`).
3. **Verification Commands**:
   - Typecheck: `npx tsc --noEmit`
   - Lint: `npm run lint` (errors fail CI; warnings are advisory)
   - Format check: `npm run format:check`
   - Targeted test: `npx vitest run path/to/x.test.ts`.
   - Browser journeys: Playwright specs in `tests/e2e/`, run by CI's `Browser journeys` job; `scripts/dev/e2e-local.sh` runs them with Docker (it builds the app, so the owner or CI runs it). Rules: `docs/testing/playwright.md`.
   - The owner runs `next dev`, `next build` and the database-writing `npm run db:*` scripts (seed, recompute-ratings); `db-migrate.yml` applies migrations once the owner approves the run a merge starts. `.claude/settings.json` deny rules block their usual command forms, and `prisma db push`, for Claude Code in every permission mode (the rules match command text, so they are a guard, not a boundary); `prisma migrate resolve` is denied and `prisma migrate deploy` asks first, so a rehearsal on a local database stays possible; `npm run db:generate` and the loopback-only `npm run db:migrate:dev` stay usable.
4. **Unit Tests Are Vitest**:
   - Tests are `__tests__/**/*.test.ts[x]`; one that needs a real Postgres is `__tests__/db/**/*.db.test.ts`. See `docs/testing/vitest.md`.

## 4. Engineering, Documentation & Review Practices

1. **Strict TypeScript & Zod Boundary Validation**:
   - Inline escapes (`eslint-disable*`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`) are rejected by `eslint.config.mjs` (`noInlineConfig`, `ban-ts-comment`): fix the underlying type. If a lint rule is wrong for a path, disable it for that path in `eslint.config.mjs` with a one-line reason.
   - Parse untrusted payloads, webhook bodies, and raw string enums through Zod schemas (`schemas/**` or `z.enum(...)`) and derive types with `z.infer<typeof schema>`. Do not use unsafe `as` casts or runtime `typeof fn === "function"` duck-typing on typed module imports.
2. **React & Sentry Discipline**:
   - List every effect dependency; never suppress `react-hooks/exhaustive-deps`. Never write `ref.current` during render — React is 18.3 (no `useEffectEvent`), so sync latest-value refs in an effect declared before the one that reads them.
   - Never capture to Sentry per row inside a loop or sweep; collect failures and report once per run. All errors share the free plan's 5,000/month quota.
3. **Where a Fact Goes**: how parts work together, with diagrams and reasons, goes in `docs/` (for people and agents); orders to agents in `AGENTS.md` and skills, with links into `docs/`; a local reason in a code comment; plans and bugs in issues; business values in Notion. A decision is written beside the part it explains, never as a new file in `docs/decisions/`. Chat and video rules with their numbers: `docs/stream/00-overview/03-rules-at-a-glance.md`. Details: `docs/AGENTS.md` and the `documentation` skill.
4. **Contiguous Numbering Discipline**:
   - Whenever a numbered file, folder, subfolder, seed phase, or index table entry (`x, x+1, x+2`) is deleted or inserted, immediately renumber all subsequent items (`x+2` -> `x+1`, etc.) and update all imports and cross-references in the same commit so numbering remains strictly contiguous with zero gaps or duplicates. Folders inside a docs domain step by ten (`00`, `10`, `20`), so one added later takes a free number between two others (`15`) and nothing is renamed.
5. **CodeRabbit CLI & PR Comment Triage**:
   - Follow `.claude/skills/workflow/references/pr-comment-triage.md` to classify and resolve every PR review comment before merging. The `coderabbit` CLI (`coderabbit review`) is an optional local check, run only when it is already installed (`command -v coderabbit`); otherwise rely on the review CodeRabbit posts on the pull request, and never install the CLI to satisfy a checklist.
   - Close issues from the pull request: `Closes #N` when it fixes all the issue reports, `Part of #N` when something is left. Never write "partly fixes #N": GitHub closes on it.
6. **Email Delivery Guard**:
   - Every send goes through `deliver()` (or its `stage()` and `attempt()` halves), and a newsletter campaign also screens each recipient with `heldRecipientDomain()` when it is queued and again when it is sent, so the pre-launch guard (`EMAIL_DELIVERY_MODE`) sees every recipient; see `docs/email/README.md`.
7. **Saved UI Designs**:
   - Keep alternative or retired UI in `design/screens/<page>/<variant>/` (a README, source under `src/` ending in `.txt`, optional `mockup.html` and `.webp` screenshots), never as live code; archive a parked UI pull request there before closing it. Index: `design/screens/README.md`.
