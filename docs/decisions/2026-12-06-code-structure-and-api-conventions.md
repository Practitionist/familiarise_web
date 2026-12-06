# ADR: Code structure, naming and HTTP API conventions

- **Status**: Accepted (owner decision, 2026-12-06). Ships in the pull request that adds this record
- **Date**: 2026-12-06
- **Author**: Platform engineering
- **Related**: [code-structure skill](../../.claude/skills/code-structure/SKILL.md), [Next.js skill](../../.claude/skills/nextjs/SKILL.md), [documentation skill](../../.claude/skills/documentation/SKILL.md); issues #2017, #2018, #2191, #1203, #2135, #654

## Context

Until this record, the repository had no written rule for file naming, where a constant or a type belongs, barrel files, import style, or how an HTTP route is named and shaped. Each area followed whatever the nearest file did. The code-structure skill now states the rules for agents. This record holds the reasoning, the measured starting point and the alternatives.

Four open issues already cover parts of this ground:

- #2017 is the canonical tracker for architecture and reorganisation.
- #2018 is its folder map: a target layout of `modules/`, `platform/` and `shared/`. None of it has started, and none of those folders exists.
- #2191 proposes naming conventions C1 to C9 as the step before the #2018 moves. It describes them as recommendations to be finalised, and none is built.
- #1203 proposes one API contract. Parts of it no longer match the code (see Decision 5).

The table is the measured state at commit `666bea280`, the base of the pull request that adds this record. "Product" means non-test files under `app`, `lib`, `components`, `utils`, `hooks`, `actions`, `types`, `schemas`, `providers`, `jobs` and `emails`. Next.js route files (`route.ts`, `page.tsx` and the like) are not counted in the casing rows.

| Measure                                                                              | Count at `666bea280`      | How counted       |
| ------------------------------------------------------------------------------------ | ------------------------- | ----------------- |
| Route handlers under `app/api`                                                       | 550                       | command 1         |
| Route handlers under the roots `user`, `users`, `consultant`, `consultants`          | 38, 1, 17, 2              | command 2         |
| Route handlers with a bare `[id]` segment; with more than two dynamic segments       | 32; 2                     | commands 3, 4     |
| Route files that export both `PUT` and `PATCH`                                       | 11                        | command 5         |
| Occurrences of `status: 400`; of `status: 422`, in route handlers                    | 454; 9                    | command 6         |
| Route handlers that answer with a `{ data … }` body                                  | 71                        | command 7         |
| Route handlers that call `withIdempotency`                                           | 4                         | command 8         |
| `export * from` statements                                                           | 17                        | command 9         |
| Files named `index.ts` or `index.tsx`; of those, files that only re-export           | 15; 11                    | command 10; parse |
| Pass-through files not named `index`; rename aliases                                 | 6; 17                     | parse             |
| Import bindings in product code that reach their symbol through a re-export          | 510, about 2% of bindings | parse             |
| Files that import the pass-through shim `hooks/use-toast.ts`                         | 136                       | command 11        |
| Product files that declare their own `DAY_MS`, `HOUR_MS`, `PAGE_SIZE`, `MB`          | 47, 25, 29, 5             | command 12; parse |
| Constants imported from three or more top-level folders                              | 49                        | parse             |
| Files in `types/`; exported types in them; files outside `types/` that import them   | 22; 91; 109               | parse             |
| Import specifiers without the `@/` alias, such as `from "lib/prisma"`                | 35 in 17 files            | command 13        |
| Product `.ts` files in kebab-case, single lower-case word, camelCase                 | 1,132; 344; 93            | parse             |
| Product `.tsx` files in PascalCase, kebab-case                                       | 742; 32                   | parse             |
| Hook-named files written `use-x`, `useX`                                             | 27; 66                    | parse             |
| Distinct folder names in lower-case or kebab-case; folders with an underscore prefix | 521 of 522; 3             | parse             |
| Files in `actions/` named `*.action.ts`                                              | 9 of 13                   | parse             |

"Parse" rows come from one-off scripts (`extract_facts.cjs`, `ratchet_baseline.cjs`, `baseline_extra.cjs`) that read import and export statements with the repository's own TypeScript compiler. The scripts are not in the repository. The numbered rows can be re-counted by hand from the repository root:

```bash
git ls-files 'app/api/**/route.ts' | wc -l                                                  # 1
git ls-files app/api/user | grep -c '/route\.ts$' # repeat for users, consultant, consultants # 2
git ls-files 'app/api/**/route.ts' | grep -c '/\[id\]/'                                     # 3
git ls-files 'app/api/**/route.ts' | awk -F'[' 'NF > 3' | wc -l                             # 4
git grep -lE '^export (async function|const) PATCH\b' -- $(git grep -lE '^export (async function|const) PUT\b' -- 'app/api/**/route.ts') | wc -l   # 5
git grep -oE 'status: 400\b' -- 'app/api/**/route.ts' | wc -l          # repeat with 422    # 6
git grep -lE 'NextResponse\.json\(\s*\{\s*data\b' -- 'app/api/**/route.ts' | wc -l          # 7
git grep -l 'withIdempotency(' -- 'app/api/**/route.ts' | wc -l                             # 8
git grep -nE '^\s*export \* from' -- '*.ts' '*.tsx' '*.mts' | wc -l                         # 9
git ls-files | grep -cE '(^|/)index\.tsx?$'                                                 # 10
git grep -lE "from ['\"]@/hooks/use-toast['\"]" | wc -l                                     # 11
git grep -nE '^(export )?const DAY_MS\b' -- app lib components utils hooks actions types schemas providers jobs emails | wc -l   # 12
git grep -nE "from ['\"](lib|components|types|utils|hooks|schemas|actions|providers|app|emails|jobs|assets)/" -- '*.ts' '*.tsx' | wc -l   # 13
```

Three things stand out. Most imports already go straight to the declaring file, so the re-export problem sits in a few files. Shared values that have an owner are imported; values with no owner (`DAY_MS`, `PAGE_SIZE`) are copied, because there is nowhere to import them from. The API has two spellings for one resource (`user` and `users`) and no stated rule for the next route.

## Decision

No rule in this record is enforced by lint or CI. Where a rule names a helper or the Next.js router, that is its enforcer; for every other rule the enforcer is code review. Rules marked **(planned)** describe something that does not exist yet.

### 1. Relationship to #2018

Build on it. Today's folders are the working layout, and #2018 stays the target. This record moves and renames no file. When #2018 moves a folder, it moves as one unit.

### 2. Where constants and types go

| Level                               | What belongs there                                                 | Where                                                                       |
| ----------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Local                               | Used by one file or one route                                      | The file itself, or `app/<route>/_lib`                                      |
| Domain-owned, importable everywhere | Owned by one domain, used by many                                  | The owner's folder under `lib/<domain>/`, declared once, imported by anyone |
| Global                              | Owned by no domain, or an entity shape used across several domains | `types/` for types; `constants/` for values **(planned)**                   |

The global constants home is a new top-level `constants/` folder with one file per topic (`time`, `size`, `pagination`, `http`). It does not exist yet. The first clean-up pull request creates it and replaces the `DAY_MS` copies.

Something is admitted to the global level only if all of these hold:

1. It is used by two or more domains.
2. It is client-safe: no `process.env`, no server SDK values, and no imports from `lib/` or `app/`.
3. A type is derived from Prisma where a model exists, and is imported with `import type`. A Zod-inferred type stays beside its schema.
4. Each file holds one topic, and there is no `index.ts`.

Two tie-breaks: a Zod schema used by two or more files goes in `schemas/`, and a client hook used by two or more routes goes in `hooks/`, with no new hooks under `lib/`. Until `constants/` exists, a new file may declare a private copy of an owner-less value when no export in its own domain has it.

### 3. Naming of files, folders and identifiers

| #   | Rule                                                                                                                                                                                                     |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1  | `.ts` files are kebab-case.                                                                                                                                                                              |
| N2  | Component `.tsx` files are PascalCase. Files under `components/ui` keep shadcn's kebab-case.                                                                                                             |
| N3  | Hook files are `use-x.ts` and export `useX`.                                                                                                                                                             |
| N4  | Folders are lower-case, and kebab-case when two words are needed. The one exception today is `schemas/slotAllocation`.                                                                                   |
| N5  | A folder that holds many of one kind is plural (`hooks`, `components`, `schemas`). Never create a singular or abbreviated twin of an existing folder, as `emails/orgs` is beside `emails/organizations`. |
| N6  | Route-private folders under `app/` start with an underscore: `_components`, `_hooks`, `_lib`.                                                                                                            |
| N7  | Page URL segments are kebab-case words. Existing public URLs do not change.                                                                                                                              |
| N8  | Suffixes in use stay as they are: `-schema.ts`, `-types.ts`, `-service.ts`, `*Client.tsx`, `.action.ts`, `.test.ts`, `.test.tsx`, `.db.test.ts`. No dot-suffix scheme is introduced.                     |
| N9  | Constants are `UPPER_SNAKE_CASE`. Types are PascalCase with no `T` or `I` prefix. Acronyms are words (`Api`, `Id`, `Url`, `Dto`).                                                                        |
| N10 | Zod schemas are named like `CreateUserSchema`; the inferred type is `CreateUser`.                                                                                                                        |
| N11 | Server actions are named `<verb><Noun>Action` and live in `<topic>.action.ts`.                                                                                                                           |
| N12 | Naming rules apply to new files, and to an existing file when it moves. There are no casing-only renames, because renames break `jest.mock` strings and tests that pin source paths.                     |

### 4. Imports and re-exports

1. `export *` is banned.
2. Pass-through re-exports (a file exporting a symbol it only imported) and rename aliases (`export const Y = ImportedX`) are banned.
3. Import a symbol from the file that declares it.
4. Use the `@/…` alias. A same-folder import may use `./`, and one or two `../` are allowed inside one domain or route folder. A bare `lib/…` specifier and three or more `../` are defects.
5. Import a type with `import type`.
6. A module's public entry files (#2018 names two: `index.ts` for the server API and `client.ts` for client-safe exports, named exports only) are allowed only once #2018's modules exist **(planned)**. No exception exists today.

### 5. The HTTP API contract

"Current" means the code already does this, through a named helper where one is given. "New routes" is a rule from this record onward. No existing route is renamed by this record.

| #   | Rule                                                                                                                                                                                                                                                                                             | Status                                                                                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | Collections are plural kebab-case nouns, as in `/api/support/cases/[caseId]`.                                                                                                                                                                                                                    | New routes                                                                                                                                                                                                                                                      |
| A2  | No new routes under the singular roots `user` and `consultant`; use `users` and `consultants`.                                                                                                                                                                                                   | New routes. The merge stays with #1203                                                                                                                                                                                                                          |
| A3  | Path parameters are named `[<resource>Id]`, with one name per resource across the tree.                                                                                                                                                                                                          | New routes                                                                                                                                                                                                                                                      |
| A4  | The signed-in user is `/api/users/me/…`. Identity comes from the session, not the path.                                                                                                                                                                                                          | New routes. The existing model is `app/api/users/me/erasure-requests`                                                                                                                                                                                           |
| A5  | Nest a resource only when it cannot exist without its parent, with at most two dynamic segments.                                                                                                                                                                                                 | New routes                                                                                                                                                                                                                                                      |
| A6  | Standard methods first. Otherwise `POST …/[<resource>Id]/<verb>` with one kebab-case verb. Read variants are query parameters, not path segments.                                                                                                                                                | New routes. `…/cancel` is the model                                                                                                                                                                                                                             |
| A7  | `GET` reads, `POST` creates or acts, `PATCH` updates part, `PUT` replaces the whole, `DELETE` removes. One file never gives `PUT` and `PATCH` unrelated meanings.                                                                                                                                | New routes                                                                                                                                                                                                                                                      |
| A8  | Query parameters are camelCase and parsed with Zod. Standard names: `search`, `status`, `sort`, `startDate`, `endDate`, `limit`, and `cursor` or `page`.                                                                                                                                         | camelCase and Zod parsing are current practice. The standard names apply to new routes                                                                                                                                                                          |
| A9  | JSON properties are camelCase and match the Prisma field names. Timestamps are RFC 3339 strings named `…At`. Money is integer paise named `…Paise`, including where the Prisma field has no suffix (`Payment.amount` is sent as `amountPaise`). Enum values are the Prisma `UPPER_SNAKE` values. | Current practice. The money rule applies to new routes                                                                                                                                                                                                          |
| A10 | The success body is `{ data, meta? }`.                                                                                                                                                                                                                                                           | New routes                                                                                                                                                                                                                                                      |
| A11 | Lists use a cursor (`?cursor=&limit=`, answered with `meta: { nextCursor, hasMore }`) for feeds that grow, and offset (`?page=&limit=`, answered with `meta: { page, limit, total }`) only for admin tables that need page jumps.                                                                | New routes. Follows #1203                                                                                                                                                                                                                                       |
| A12 | The error body is `{ error, code, detail?, errorId? }`. `error` is a sentence safe to show the user, and `code` is a stable `UPPER_SNAKE` string.                                                                                                                                                | New routes, and partly current: the client reads it with `apiErrorSchema` in `lib/fetch-helpers.ts`; `supportError` and a `Refusal` answered by `apiError` send `error` and `code`. For any other error `apiError` sends `error` and `errorType` with no `code` |
| A13 | Status codes: 400 invalid input, 401, 403, 404, 409 state conflict, 429 and 503 with `Retry-After`; 201 on create; 204 with no body.                                                                                                                                                             | Current practice                                                                                                                                                                                                                                                |
| A14 | A new money `POST` with no natural unique key accepts an `Idempotency-Key` header through `withIdempotency` in `lib/api/idempotency.ts`. Where a unique column already dedupes the write, that is used instead.                                                                                  | Current helper                                                                                                                                                                                                                                                  |
| A15 | No version prefix. Changes to a route that has callers are additive. A breaking change is a new route, and the old one is removed after its callers move. A route that a released mobile build calls stays until that build is retired.                                                          | New routes                                                                                                                                                                                                                                                      |
| A16 | Anything a mobile app, webhook, cron or third party calls is a Route Handler. A Server Action is for a web-only form. Both call one function in `lib/`.                                                                                                                                          | Matches the table in the Next.js skill                                                                                                                                                                                                                          |

Parts of #1203 this record supersedes or corrects:

- **Error body.** #1203 proposes a nested `{error: {code, message, details?}}`. The client schema `apiErrorSchema` already reads the flat shape in A12, and `supportError` and a `Refusal` answered by `apiError` already send it, so A12 stands.
- **Target paths.** #1203 names `/api/slots/**`, `/api/support-tickets/**`, `/api/webhooks/stripe` and `/api/waitlist`. None exists. The surfaces are `/api/scheduling/**` and `/api/support/**`.
- **Cleanup routes.** #1203 proposes one `POST /api/cron/run`. The code solved this differently, with the single route `app/api/cleanup/[job]/route.ts`.

The rest of #1203 still holds and stays there: plural roots, removing the `crud-with-plan`, `request-for-approval` and `availability-with-allocation` routes, cursor pagination for feeds, and wider use of `Idempotency-Key`.

### 6. Clean as you touch

The count of existing defects falls through a written rule, not a script and not a sweep.

1. **New and changed code follows every rule above.** No pull request adds a defect, apart from the private copy that Decision 2 allows until `constants/` exists.
2. **In each file the pull request already edits, also fix these when the fix stays inside that file:**
   - a private copy of a constant that has a canonical export with the same value: import it;
   - an import that reaches a symbol through a re-export: import from the declaring file;
   - a bare `lib/…` specifier or a `../../..` path: use `@/…`;
   - a local type identical to an exported one: `import type` it;
   - an export in that file with no importer: delete it (root `AGENTS.md`, section 1.2).
3. **Limits.** No file renames or moves, no route path or parameter-name changes, and no edits to files the pull request does not otherwise touch. Stop at about 40 changed lines of clean-up. In `lib/payments/**` and `prisma/**`, only import-path fixes. Tests pass before and after. Stop when a fix needs a decision about behaviour, access or money.
4. **Keep it reviewable.** The fixes go in their own commit titled `chore(structure): …`, and the pull request body lists them under "Structure fixes". If none were made, it says why in one line.
5. **Bigger items go to issue #2191**, not into the pull request. The `hooks/use-toast.ts` shim, with 136 importing files, is one.

There is no per-pull-request quota.

### 7. Not decided here

- API versioning beyond "additive only" (A15). The versioning decision stays with #1203.
- The `withRoute()` wrapper, the `user` to `users` merge, the event-type factory and auth-helper adoption. They stay with #1203.
- The Zod 4 migration. It stays with #654, and this record changes no Zod code.
- Any check script or CI gate for these rules.

## Alternatives considered

Quotations are from the pages listed under Sources.

### Layout

| Alternative                                                | Who recommends it                                                                                                   | Why it lost here (or: chosen)                                                                                                  |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| "Store project files outside of `app`"                     | Next.js docs list it as one of three strategies and rank none: "choose a strategy that works for you and your team" | **Chosen as the working layout.** It is what the tree already is                                                               |
| "Store project files in top-level folders inside of `app`" | Next.js docs, same list                                                                                             | It would move every shared folder, which #2018 will move again                                                                 |
| "Split project files by feature or route"                  | Next.js docs, same list                                                                                             | Adopted in part: route-private `_components`, `_hooks`, `_lib` (N6). Shared code stays outside `app`                           |
| Type-based top-level folders only                          | The current tree                                                                                                    | Kept for now. It gives no scope below "global", which the placement levels add                                                 |
| Feature folders, `features/<name>/…`                       | bulletproof-react                                                                                                   | Close to #2018's `modules/`. Adopting it now would move files twice                                                            |
| Feature-Sliced Design                                      | feature-sliced.design. It also says: "If the current architecture works, maybe it's not worth changing."            | The largest migration. Its docs say "FSD is primarily intended for frontends"; this app also holds jobs, emails and API routes |
| A hybrid: global folders plus route-private folders        | The third Next.js strategy has this shape; bulletproof-react pairs global folders with feature folders              | **Chosen**, as the interim until #2018                                                                                         |

### Barrels and re-exports

| Alternative                            | Who recommends it                                                                                                                                                                                                                                    | Why it lost here (or: chosen)                                                                        |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| No barrels in application code         | TkDodo (a library entry point is "the only place where a barrel makes sense"); bulletproof-react ("it is recommended to import the files directly"); Next.js docs ("Try to import directly from specific files when possible"); Vercel's React skill | **Chosen for today's tree**                                                                          |
| One named-export entry file per module | Feature-Sliced Design ("usually implemented as an index file with re-exports"); #2018                                                                                                                                                                | **Chosen for later (planned)**: allowed only once #2018's modules exist                              |
| Leave barrels and rely on the bundler  | Next.js `optimizePackageImports`, which its docs describe for packages                                                                                                                                                                               | Not confirmed to help first-party barrels. It does nothing for tests, type-checking or import cycles |

### Shared types and constants

| Alternative                                         | Who recommends it                                                                                      | Why it lost here (or: chosen)                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| One global `types/` and `constants/` for everything | bulletproof-react ("shared types used across the application"); the Next.js Learn course               | Grows without limit. Feature-Sliced Design: "Avoid creating the `shared/types` folder."        |
| Owner-domain files, imported by anyone              | Prisma docs (derive the type beside the query; hand-written copies "increases the maintenance burden") | **Chosen for anything with an owner.** It is how the 49 widely imported constants already work |
| A small shared kernel                               | Eric Evans: "Keep this kernel small."                                                                  | **Chosen for the global level**, through the four admission rules                              |
| Hybrid of the three                                 | Feature-Sliced Design's full model is closest                                                          | **Chosen**: local, then domain-owned, then global                                              |
| Topic modules inside `lib/` instead of `constants/` | No source read prefers it for owner-less values                                                        | Harder to find. `constants/` sits next to `types/` and can move to `shared/` as one unit       |

### File, hook and folder names

| Alternative                                              | Who recommends it                                                                                                  | Why it lost here (or: chosen)                                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| kebab-case for every file, components included           | Angular style guide ("Separate words within a file name with hyphens"); `unicorn/filename-case` default; shadcn/ui | Lost for components: 742 PascalCase `.tsx` files against 32. **Chosen for `.ts` files** (N1)                      |
| PascalCase component files                               | Airbnb React guide: "Use PascalCase for filenames."                                                                | **Chosen** (N2), with `components/ui` exempt                                                                      |
| Hook files as `useX.ts`                                  | The majority today (66 files against 27)                                                                           | Owner decision for `use-x.ts`, following #2191 C3 and shadcn's `use-toast`. Existing files change only when moved |
| Hook files as `use-x.ts`                                 | shadcn/ui ("hooks such as `use-media-query` or `use-toast`"); #2191 C3                                             | **Chosen** (N3). The exported function is still `useX`, which React requires                                      |
| camelCase folders                                        | No source read                                                                                                     | 521 of 522 folder names are already lower-case or kebab-case                                                      |
| kebab-case folders, camelCase only inside route brackets | `eslint-plugin-check-file` preset `NEXT_JS_APP_ROUTER_CASE`; bulletproof-react                                     | **Chosen** (N4, A3)                                                                                               |
| Singular folder names                                    | No source read states a rule. Steiger has a rule that names are consistent "in terms of pluralization"             | **Plural chosen** (N5), matching the existing folders                                                             |

### API paths and actions

| Alternative                                   | Who recommends it                                                                          | Why it lost here (or: chosen)                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| kebab-case path segments                      | Zalando ("MUST use kebab-case for path segments"); Azure (kebab-casing "preferred")        | **Chosen** (A1). Existing segments are already lower-case or kebab-case                              |
| camelCase path segments                       | Google AIP-122 ("Collection identifiers **must** be in `camelCase`")                       | Would rename existing routes                                                                         |
| Plural collections                            | Google AIP-122, Azure and Zalando all require it                                           | **Chosen** (A1, A2)                                                                                  |
| Bare `[id]` parameters                        | Common in Next.js examples                                                                 | The Next.js router rejects the same name twice in one path. Resource-specific names always pass (A3) |
| Action as a `:verb` suffix                    | Google AIP-136; Azure                                                                      | It has no documented mapping onto Next.js route folders                                              |
| Action as a noun sub-resource                 | Zalando ("MUST keep URLs verb-free")                                                       | Would rename the existing `…/cancel` routes and differs from #1203                                   |
| Action as a trailing verb segment with `POST` | #1203; the existing routes. Azure's design notes allow that "Other patterns are possible." | **Chosen** (A6)                                                                                      |
| Action as a `PATCH` of a status field         | Google and Azure both say to prefer standard methods when they fit                         | **Chosen as the first choice** in A6 ("standard methods first")                                      |

### Payloads, errors, pagination and versions

| Alternative                                            | Who recommends it                                                                                         | Why it lost here (or: chosen)                                                                   |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| camelCase JSON and query parameters                    | Azure ("use camel case for all JSON field names"); JSON:API ("Member names SHOULD be camel-cased")        | **Chosen** (A8, A9). It matches Prisma field names with no mapping layer                        |
| snake_case JSON and query parameters                   | Zalando ("MUST property names must be snake_case (and never camelCase)")                                  | Needs a mapping layer between Prisma and the wire                                               |
| RFC 9457 problem details                               | The IETF standard (it obsoletes RFC 7807); Zalando ("MUST support problem JSON")                          | The client schema and two server helpers already use the flat shape; switching would break them |
| Nested `{ error: { code, message } }`                  | Google AIP-193, Azure, and #1203                                                                          | Same reason. #1203's shape is superseded by A12                                                 |
| Flat `{ error, code, detail }`                         | The existing helpers                                                                                      | **Chosen** (A12)                                                                                |
| 422 for invalid input                                  | RFC 9457's validation example uses it                                                                     | **400 chosen** (A13): current practice, and Zalando says 400 "instead of using 422"             |
| Cursor everywhere                                      | Zalando ("SHOULD prefer cursor-based pagination, avoid offset-based pagination")                          | **Chosen for feeds** (A11). Admin tables need page jumps                                        |
| Other pagination vocabularies                          | Google (`page_size`, `page_token`), Azure (`top`, `skip`, `nextLink`), Stripe (`limit`, `starting_after`) | The names in A11 follow #1203 and existing use                                                  |
| `/v1` path prefix                                      | Google AIP-185 ("included as the first part of the URI path")                                             | Not decided here. A15 is "additive only"; the decision stays with #1203                         |
| Version in a query parameter or media type; no version | Azure (`api-version`); Zalando ("MUST not use URL versioning", "SHOULD avoid versioning")                 | Not decided here                                                                                |

### How existing defects come down

| Alternative                                    | Who recommends it                                                                              | Why it lost here (or: chosen)                                                                                |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Fix in files the pull request already touches  | Robert C. Martin ("you clean up at least one other thing"); Martin Fowler                      | **Chosen** (step 2). The file is already open, so the cost is small                                          |
| Separate commit inside the same pull request   | Follows from Google ("usually best to do refactorings in a separate CL") and Fowler's two hats | **Chosen** (step 4)                                                                                          |
| Separate pull request for all structure work   | Kent Beck ("Constrain PRs to only contain one kind of change or the other. Never both.")       | **Chosen for large items only** (step 5). For small ones, Fowler warns that "another day often doesn't come" |
| A fixed number of fixes per pull request       | No source read gives a number                                                                  | Kent Beck calls a fixed tidying share a "Terrible idea!"                                                     |
| ESLint bulk suppressions                       | ESLint, from v9.24.0                                                                           | Owner decision for a written rule over a gate. A gate remains the fallback (see Consequences)                |
| `eslint-seatbelt`                              | Its README: "it starts loose, but can only get tighter"                                        | Same reason                                                                                                  |
| dependency-cruiser baseline (`--ignore-known`) | dependency-cruiser                                                                             | Same reason. It would also add a tool                                                                        |
| A Knip issue budget (`--max-issues`)           | Knip's "Adopt Knip gradually" guide                                                            | Same reason. The Knip workflow is disabled                                                                   |

## Consequences

- **The clean-as-you-touch rule is guidance, not enforcement.** Reviewers are the only check. If the rule is ignored, a small check script is the fallback, as a separate decision. The Claude Code documentation makes the same point about instruction files: they are "context, not enforced configuration".
- **The rule overrides a vendor default on purpose.** Sample prompts published by Anthropic and OpenAI tell agents not to clean up code they were not asked to change ("A bug fix doesn't need surrounding code cleaned up."). The rule is therefore written as a fixed, checkable list with limits.
- **Files nobody edits do not improve.** The few large items that need their own pull request are listed on #2191.
- **Old names stay until a file is touched or moved.** The 93 camelCase `.ts` files, the 66 `useX` hook files, the 32 bare `[id]` routes and the routes under `user` and `consultant` keep their names. Two styles will coexist for some time.
- **`constants/` does not exist yet.** Until the first clean-up pull request creates it, an owner-less value such as `DAY_MS` has nowhere to be imported from.
- **Decision 5 and #1203 now disagree on the error body.** #1203 stays open for the implementation work.
- **`docs/api/support-tickets-mobile.md` is out of date.** It describes `/api/user/support-tickets` routes that no longer exist. This record does not fix it.
- **The Zod 4 migration stays with #654.** This record changes no Zod code. Counts taken while writing it suggest #654's estimate is low; they belong on that issue, not here.

## Sources

Read on 2026-12-06. Each line gives the version or date the page applies to.

Structure and barrels:

- Next.js project structure (v15 docs, last updated 2025-10-10): https://nextjs.org/docs/15/app/getting-started/project-structure ; local development guide (v15 docs): https://nextjs.org/docs/15/app/guides/local-development
- bulletproof-react, project structure and project standards (`master`): https://github.com/alan2207/bulletproof-react/blob/master/docs/project-structure.md and https://github.com/alan2207/bulletproof-react/blob/master/docs/project-standards.md
- Feature-Sliced Design (v2.1 docs): https://feature-sliced.design/docs/get-started/overview , https://feature-sliced.design/docs/reference/public-api , https://feature-sliced.design/docs/guides/examples/types , https://feature-sliced.design/docs/guides/tech/with-nextjs
- TkDodo, "Please Stop Using Barrel Files" (2024-07-26): https://tkdodo.eu/blog/please-stop-using-barrel-files
- Vercel React best-practices skill, rule `bundle-barrel-imports` (metadata dated January 2026): https://github.com/vercel-labs/agent-skills/tree/main/skills/react-best-practices
- Eric Evans, Domain-Driven Design Reference (2015), "Shared Kernel": https://www.domainlanguage.com/wp-content/uploads/2016/05/DDD_Reference_2015-03.pdf
- Prisma, partial structures of model types: https://www.prisma.io/docs/orm/prisma-client/type-safety/operating-against-partial-structures-of-model-types ; Next.js Learn, chapter 1: https://nextjs.org/learn/dashboard-app/getting-started

Naming:

- Airbnb React style guide (`master`): https://github.com/airbnb/javascript/tree/master/react ; Angular style guide: https://angular.dev/style-guide
- `unicorn/filename-case` (v65.0.1): https://github.com/sindresorhus/eslint-plugin-unicorn/blob/v65.0.1/docs/rules/filename-case.md
- shadcn/ui `components.json`: https://ui.shadcn.com/docs/components-json ; React, custom Hooks: https://react.dev/learn/reusing-logic-with-custom-hooks
- `eslint-plugin-check-file`, folder naming (`main`): https://github.com/dukeluo/eslint-plugin-check-file/blob/main/docs/rules/folder-naming-convention.md ; Steiger `inconsistent-naming`: https://github.com/feature-sliced/steiger

HTTP API:

- Google AIP-122, 136, 158, 185 and 193 (`master`): https://google.aip.dev/122 , https://google.aip.dev/136 , https://google.aip.dev/158 , https://google.aip.dev/185 , https://google.aip.dev/193
- Microsoft Azure REST API Guidelines and Considerations for Service Design (`vNext`): https://github.com/microsoft/api-guidelines/blob/vNext/azure/Guidelines.md and https://github.com/microsoft/api-guidelines/blob/vNext/azure/ConsiderationsForServiceDesign.md
- Zalando RESTful API Guidelines (last updated 2026-11-30): https://opensource.zalando.com/restful-api-guidelines/
- JSON:API recommendations (v1.1): https://jsonapi.org/recommendations/
- RFC 9457, Problem Details for HTTP APIs (July 2023): https://www.rfc-editor.org/rfc/rfc9457.txt
- Stripe API pagination: https://docs.stripe.com/api/pagination
- Next.js router source, slug-name checks (`canary`; the same messages are in the installed 15.5.29): https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/router/utils/sorted-routes.ts

Clean-up and ratchets:

- Robert C. Martin, "The Boy Scout Rule": https://github.com/97-things/97-things-every-programmer-should-know/blob/master/en/thing_08/README.md
- Martin Fowler, "Opportunistic Refactoring" (2011-11-01): https://martinfowler.com/bliki/OpportunisticRefactoring.html ; "An example of preparatory refactoring", for the two hats (2015-01-05): https://martinfowler.com/articles/preparatory-refactoring-example.html
- Google Engineering Practices, "Small CLs": https://google.github.io/eng-practices/review/developer/small-cls.html
- Kent Beck, "Structure & Behavior PRs" (2021-02-11): https://newsletter.kentbeck.com/p/structure-and-behavior-prs ; "30% Tidying?" (2021-01-28): https://newsletter.kentbeck.com/p/30-tidying
- Claude Code memory docs: https://code.claude.com/docs/en/memory ; Anthropic prompting best practices: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices ; OpenAI GPT-5 prompting guide: https://github.com/openai/openai-cookbook/blob/main/examples/gpt-5/gpt-5_prompting_guide.ipynb
- ESLint v9.24.0 release (2025-04-04): https://eslint.org/blog/2025/04/eslint-v9.24.0-released/ ; `eslint-seatbelt`: https://github.com/justjake/eslint-seatbelt ; dependency-cruiser CLI: https://github.com/sverweij/dependency-cruiser/blob/main/doc/cli.md ; Knip, "Adopt Knip gradually": https://knip.dev/guides/adopt-gradually

## Deprecated & Superseded Approaches

- **Unwritten convention.** Before this record, naming, placement, import style and API shape followed the nearest file. That is why two casings, two hook spellings and two root spellings exist. Treat an older file as history, not as a pattern to copy.
- **The nested error body in #1203**, `{error: {code, message, details?}}`, is superseded by the flat shape in A12.
- **The target paths in #1203** (`/api/slots/**`, `/api/support-tickets/**`, `/api/webhooks/stripe`, `/api/waitlist`) were never built and are not targets.
- **Private copies of shared values** such as `DAY_MS` are superseded by one declaration in `constants/` **(planned)**.
- **Pass-through shims** such as `hooks/use-toast.ts` are superseded by importing from the declaring file. Root `AGENTS.md` section 1.2 already bans back-compat shims for internal callers.
- **A scripted ratchet** (proposed in #2191 as a Knip count that must not grow) is not adopted. The written rule in Decision 6 replaces it.
