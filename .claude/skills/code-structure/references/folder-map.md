# Folder map: what each top-level folder holds today and where it goes later

What belongs in each top-level code folder now, what must stay out of it, who may import whom, and where issue #2018 plans to send each folder. Naming is in `naming.md`; files under a route are in `app-router-layout.md`; constants and types are in `constants-and-types.md`.

## 1. Status

1. **Today's folders are the working layout.** Put new code in the folders in section 2.
2. **The #2018 target folders do not exist.** There is no `modules/`, no `platform/` and no `shared/` folder, and no `src/`. Every "Planned" cell below describes a move that has not started.
3. **The global constants folder `constants/` is planned, not built.** Its own pull request creates it; see `constants-and-types.md`.
4. **Do not create a new top-level folder in a feature pull request**, including the planned ones.

## 2. The folders today

| Folder          | Put here now                                                                                                                                                                                                | Keep out                                                                                                                                                                                                            | Planned (#2018)                                                                                                                    |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `app/`          | Next.js route files (`page`, `layout`, `route`, `loading`, `error`, `not-found`) and code used by one route, in `_components`, `_hooks` or `_lib`                                                           | Code used by two or more routes. Anything that a file outside `app/` imports. Logic that a job or a second route also runs                                                                                          | Stays. Route handlers shrink to parse, authorise, one module call, respond                                                         |
| `components/`   | React components (`.tsx`), grouped by surface or domain, for example `components/dashboard` and `components/appointments`                                                                                   | New hooks, services, policies and label maps, and new `hooks`, `services` or `utils` sub-folders. `components/planner/services` and `components/chat/utils` are older; do not copy them                             | Stays, grouped by surface. Will import only a module's client-safe entry file                                                      |
| `components/ui` | shadcn primitives and the design-system pieces built on them, with the generated kebab-case names                                                                                                           | Components that know a domain (booking, payments, support). Data fetching                                                                                                                                           | Stays as the design system. `lib/ui` and `lib/forms` join it                                                                       |
| `lib/`          | Domain and infrastructure code, in `lib/<domain>/`: server logic, read models (`lib/data`), pure helpers, and the constants and types a domain owns                                                         | New loose files directly in `lib/`. Imports of `components/`, `hooks/`, `actions/` or `app/`                                                                                                                        | Dissolved into domain modules, a platform layer and a shared kernel                                                                |
| `utils/`        | Nothing new. Edit the existing files in place: the scheduling engine in `utils/scheduling-engine`, the Redis lock in `utils/appointmentlock.ts`, and `utils/tailwind.ts`, which `components.json` points at | New files. Files moved in from `lib/`, or out to it                                                                                                                                                                 | Dissolved                                                                                                                          |
| `hooks/`        | Client hooks used by more than one route: generic UI hooks at the top (`hooks/use-hydrated.ts`), domain hooks in a sub-folder (`hooks/scheduling`)                                                          | Helpers that are not hooks. A hook used by one route, which goes in that route's `_hooks`                                                                                                                           | Generic hooks stay. Domain hooks move to the owning module                                                                         |
| `actions/`      | Server Actions for web-only forms: files that start with `"use server"`, named `<topic>.action.ts`                                                                                                          | Server helpers without `"use server"`. The files in `actions/maintenance` and `actions/stream/chat/channel.action.ts` are that; add no more. Anything a mobile app, webhook or cron calls, which is a Route Handler | Each action moves to its module                                                                                                    |
| `types/`        | The global level for types: entity shapes that two or more domains read, derived from Prisma (`types/consultant.ts`), and the ambient `.d.ts` files                                                         | Types one domain owns. Functions and constants. Imports from `lib/` or `app/`                                                                                                                                       | Domain types move to the owning module. Only ambient `.d.ts` files stay                                                            |
| `schemas/`      | Zod schemas for request bodies, query strings and shared response shapes, with their inferred types. One topic per file                                                                                     | A schema used by one route, which stays in that route                                                                                                                                                               | Each schema moves to its module. `schemas/shared.ts`, `schemas/enums.ts` and `schemas/list-date-filter.ts` go to the shared kernel |
| `providers/`    | React context providers that a layout mounts for the whole app shell                                                                                                                                        | Feature state. Hooks                                                                                                                                                                                                | Moves under `components/`                                                                                                          |
| `jobs/`         | Nothing new. A background job is one function in `lib/<domain>/`, registered in `lib/cron/cleanup-registry.ts` (`AGENTS.md` §1.1, `lib/cron/AGENTS.md`)                                                     | New `jobs/<domain>/<job>.ts` wrappers                                                                                                                                                                               | Wrappers deleted. Job bodies move to their module                                                                                  |
| `emails/`       | React Email templates (`.tsx`, PascalCase), grouped by domain, with shared pieces in `emails/components`. The code that sends them is in `lib/email/senders`                                                | Send logic. Database reads. Types that non-template code imports                                                                                                                                                    | Moves into the communications module                                                                                               |
| `scripts/`      | Programs a person or CI runs from the command line, for example `scripts/ci`, `scripts/db` and `scripts/dev`                                                                                                | Anything product code imports. New job implementations (`AGENTS.md` §1.1)                                                                                                                                           | Job libraries move to their module. Operator and CI programs stay                                                                  |
| `prisma/`       | `prisma/schema.prisma`, the SQL sidecars in `prisma/sql` and the seed files. Rules: `prisma/AGENTS.md`                                                                                                      | Application code                                                                                                                                                                                                    | One schema file per module. The rest is unchanged                                                                                  |
| `__tests__/`    | Every Jest test, grouped by domain (`__tests__/payments`). Fixtures in `__tests__/fixtures`. Database-tier tests in `__tests__/db`, named `.db.test.ts`                                                     | Nothing else. Do not put a `*.test.ts` file beside source; none exists today                                                                                                                                        | Tests move next to their module. Cross-module suites stay                                                                          |
| `tests/`        | Harnesses that run outside Jest: `tests/typescript/race-conditions`, run by `npm run test:race`                                                                                                             | Jest tests                                                                                                                                                                                                          | Renamed by purpose (race, load)                                                                                                    |

## 3. Placement rules

1. **New shared code goes under `lib/<domain>/`.** Use an existing domain folder; list them with the first command in section 6. Create a new domain folder only when no existing domain owns the code.
2. **No new loose files directly in `lib/`.** Files such as `lib/prisma.ts` and `lib/auth.ts` stay where they are. A new file about auth goes in `lib/auth`, not beside it.
3. **No moves between `utils/` and `lib/`.** #2018 moves both, so a move now moves the same file twice.
4. **Nothing in product code imports `scripts/`.** Several files import `scripts/` today, for example `lib/cron/cleanup-registry.ts`; the fourth command in section 6 lists them. They are known defects. Add none: put the function in `lib/<domain>/` and let the script call it.
5. **`components/ui` is for shadcn primitives.** A component that names a domain goes in `components/<domain>/`.
6. **No non-component logic under `components/` in new code.** A hook goes to `hooks/`. A service, policy or label map goes to `lib/<domain>/`. A helper used by one component stays in that component's file, not exported.
7. **No new hooks under `lib/`.** A shared client hook goes in `hooks/`, in `hooks/<domain>/` when a domain owns it. `lib` may not import `components/` or `hooks/` (section 4).
8. **A domain keeps one name in every folder** (`naming.md` section 2). Before creating `lib/<domain>/`, check that `components/` and `emails/` do not already use another name for it.

## 4. Who may import whom

| Rule                                                                       | Checked by                                                                                                                   |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Nothing outside `app/` imports from `app/`                                 | The `no-restricted-imports` rule in `eslint.config.mjs`, for files under `lib`, `components`, `hooks`, `types` and `schemas` |
| `lib/` does not import `components/`, `hooks/` or `actions/`               | Review. Second command in section 6                                                                                          |
| `types/` and the planned `constants/` import nothing from `lib/` or `app/` | Review. Third command in section 6                                                                                           |
| Product code does not import `scripts/`                                    | Review. Fourth command in section 6                                                                                          |
| A `page`, `route` or `layout` file is never imported as a module           | Review. See `imports-and-re-exports.md`                                                                                      |

Gaps in the `no-restricted-imports` rule. Follow the rule anyway:

1. **Folders it does not list:** `utils`, `actions`, `providers`, `jobs` and `emails`. Example of what gets through: `utils/onboarding-shared.ts` imports from `app/form/onboarding`.
2. **Dynamic `import()`.** Example: `lib/payments/discovery/dispute-discovery.ts` loads `app/api/webhooks/utils.ts` with `await import(...)`.
3. **Relative paths into `app/`** are matched only for `app/dashboard`, `app/api` and `app/explore`.
4. **A bare `app/…` specifier** is matched only under `app/dashboard`, `app/api` and `app/explore`. Bare specifiers are banned separately in `imports-and-re-exports.md`.

A new top-level folder is covered by the rule only after its glob is added to the `files` list of that block.

Older files break the unchecked rules, for example `lib/meeting.ts` (imports `actions/`), `lib/documents/use-file-download.ts` (imports `hooks/`) and `types/support-case.ts` (imports `lib/`). Do not add to them, and do not fix them in passing: each fix moves a declaration.

## 5. Folder names pinned by tooling

Renaming or moving one of these folders changes the listed file in the same pull request.

| Folder                                                                | Pinned by                                                                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `components/`, `components/ui`, `lib/`, `hooks/`, `utils/tailwind.ts` | The `aliases` block in `components.json`, which the shadcn generator reads                                                                  |
| Every top-level folder                                                | The single `@/*` path alias and `baseUrl` in `tsconfig.json`, and the `^@/(.*)$` mapping in `jest.config.ts`. Do not add per-folder aliases |
| `lib`, `components`, `hooks`, `types`, `schemas`                      | The `files` globs of the `no-restricted-imports` block in `eslint.config.mjs`                                                               |
| `emails/`                                                             | The `email:dev` script in `package.json` and the `entry` list in `knip.json`                                                                |

## 6. Verify

```bash
# 1. Existing domain folders under lib/.
git ls-files lib | grep / | cut -d/ -f2 | grep -v '\.' | sort -u

# 2. lib/ importing components/, hooks/ or actions/.
git grep -nE "from ['\"]@/(components|hooks|actions)/" -- lib

# 3. types/ importing lib/ or app/.
git grep -nE "from ['\"]@/(lib|app)/" -- types

# 4. Product code importing scripts/.
git grep -lE "['\"]@/scripts/" -- app lib components hooks utils actions jobs

# 5. Loose files your branch adds directly in lib/, and files it adds to utils/ or jobs/.
git diff --name-only --diff-filter=A origin/dev... | grep -E '^(lib/[^/]+|utils/.+|jobs/.+)$'
```

Commands 2 to 4 print the known older cases. A line your change adds is a defect. Command 5 prints nothing when the branch is clean.

## Deprecated & Superseded Approaches

- **Earlier layout plans** (`src/`, an `infra/<vendor>` layer, per-layer import aliases) are closed and replaced by #2018. Do not introduce them.
- **`jobs/<domain>/<job>.ts` and `scripts/<domain>/<job>.ts` wrappers around one job** are banned by `AGENTS.md` §1.1. The existing ones stay until their module moves.
- **Kind-folders inside a component feature** (`services`, `utils`, `hooks` under `components/<domain>/`) are the older pattern.
