# Imports and re-exports: one symbol, one path

How a file imports another, and which re-export patterns are banned. Where a declaration lives is in `constants-and-types.md` and `folder-map.md`; files under a route are in `app-router-layout.md`.

## 1. The rules

1. **Import a symbol from the file that declares it.** One symbol has one import path. Find it with command 4 in section 4.
2. **A file exports only what it declares.** `AGENTS.md` §1.2 already bans re-export shims and back-compat aliases for internal callers.
3. **Imports use `@/…`.** An import from the same folder may use `./`, and one or two `../` are allowed inside one domain or route folder. A bare `lib/…` specifier and a path with three or more `../` are defects.
4. **Route files and anything under `app/` are not libraries.** Sections 2.8 to 2.10.
5. **No exception exists today.** Planned: once the #2018 modules exist, each module gets a public entry file with named exports only (#2018 names two, `index.ts` for the server API and `client.ts` for client-safe exports). `export *` stays banned there too.

## 2. Banned patterns

Each "Before" is in the tree today. Do not copy it. Section 3 says which fixes you may make in passing.

### 2.1 `export * from`

```ts
// Before: lib/data/explore-organisations.ts forwards another file's exports…
export * from "@/lib/explore/organisation-types";
// …so app/api/organizations/public/route.ts imports through it.
import { ORGANISATIONS_PER_PAGE } from "@/lib/data/explore-organisations";

// After: no forwarding; the importer names the declaring file.
import { ORGANISATIONS_PER_PAGE } from "@/lib/explore/organisation-types";
```

### 2.2 Pass-through `export { x } from`

```ts
// Before: lib/dashboard/money-state.ts
export { TONE_CLASS, type Tone } from "@/lib/ui/tone";

// After: the line is deleted; importers write
import { TONE_CLASS, type Tone } from "@/lib/ui/tone";
```

The same applies to `import { X } from "…"; export { X };`. A whole file of this is a shim: `hooks/use-toast.ts` only re-exports `components/ui/use-toast.ts`.

### 2.3 Rename alias

```ts
// Before: utils/scheduling-engine/intervals.ts gives an imported constant a second name.
export const THIRTY_MIN_MS = SCHEDULING_INTERVAL_MS;

// After: the alias is deleted; its users import the one name.
import { SCHEDULING_INTERVAL_MS } from "@/lib/appointments/occurrences";
```

`export type Y = ImportedX` is the same defect. Exports that Next.js requires by name, such as `size` and `contentType` in an `opengraph-image` file, are not aliases.

### 2.4 New `index.ts` barrels

```ts
// Before: lib/compliance/index.ts re-exports its sibling files. Nothing imports "@/lib/compliance".
export * from "./tds";

// After: no index file. Callers already import the file they need.
import { isValidPan } from "@/lib/compliance/tds";
```

Do not add an `index.ts`, and do not add an export to an existing one. An index file that declares symbols itself, such as `lib/email/index.ts`, is the correct import path for those symbols only.

### 2.5 One symbol through two paths

```ts
// Before: both spellings are in use.
import { EMAIL_BUDGET_MS } from "@/lib/email"; // re-export
import { EMAIL_BUDGET_MS } from "@/lib/email/config"; // declaration

// After: only the declaring file.
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
```

### 2.6 Bare `baseUrl` specifier, and 2.7 `../../..` paths

```ts
// Before: app/api/staff/feedbacks/route.ts (bare) and app/api/webhooks/utils.ts (deep relative)
import prisma from "lib/prisma";
import prisma from "../../../lib/prisma";

// After
import prisma from "@/lib/prisma";
```

### 2.8 Importing a `page`, `route` or `layout` file as a module

```ts
// Before: app/api/staff/appointments/[appointmentId]/cancel/route.ts calls another route's handler.
import { POST as cancelAppointment } from "@/app/api/appointments/[appointmentId]/cancel/route";

// After: both handlers call one function in lib/<domain>/. A route file exports handlers and route config only.
```

This covers types too: `app/checkout/checkout-success/page.tsx` imports two types from `app/api/checkout/verify/route.ts`. A type both sides need is declared in `schemas/` or `lib/<domain>/`.

### 2.9 Importing into `app/` from outside it

```ts
// Before: utils/onboarding-shared.ts (static) and lib/payments/discovery/dispute-discovery.ts (dynamic)
import { stepKeyForField } from "@/app/form/onboarding/field-map";
const { handleDisputeCreated, DeferSignal } =
  await import("@/app/api/webhooks/utils");

// After: the shared code moves to lib/<domain>/ and both sides import it from there.
```

The `no-restricted-imports` rule in `eslint.config.mjs` catches neither line: `utils` is not in its file list, and it does not see `import()`.

### 2.10 Reaching into another route's private folder

```ts
// Before: app/dashboard/consultant/[consultantId]/layout.tsx
import { ViewerZone } from "@/app/support/_components/ViewerZone";

// After: a component two routes use lives under components/<domain>/ (path shown is after the move).
import { ViewerZone } from "@/components/support/ViewerZone";
```

## 3. Which fixes fit in passing

| Fix                                                                                                      | Size           | Do it                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Repoint an import in the file you are editing to the declaring file (2.1, 2.2, 2.4, 2.5)                 | One file       | In passing, under `clean-as-you-touch.md`. First check that the declaring file is importable from yours (client or server)                     |
| Rewrite a bare or `../../..` specifier as `@/…` (2.6, 2.7)                                               | One file       | In passing                                                                                                                                     |
| Delete a re-export, alias or shim that still has importers                                               | Every importer | Its own pull request. `hooks/use-toast.ts` is the largest case; tests also name its path in `jest.mock(...)` strings, which fail no type check |
| Delete a re-export that nothing imports (`lib/appointments/status-guards.ts`, `lib/compliance/index.ts`) | One file       | Only when that file is already in your diff (`AGENTS.md` §1.2). Otherwise list it in issue #2191                                               |
| Move a declaration out of a route file or out of `app/` (2.8, 2.9, 2.10)                                 | Several files  | Its own pull request                                                                                                                           |

## 4. Verify

```bash
# 1. export * and single-line pass-through re-exports (2.1, 2.2).
git grep -nE "^\s*export (\*|(type )?\{[^}]*\}) from" -- app lib components utils hooks actions schemas types providers jobs emails
# 2. Every export list, export * and one-name alias your branch adds (2.1 to 2.3). None may forward an import.
git diff origin/dev... | grep -E "^\+\s*export ((type )?\{|\*|(const|type) \w+ = [A-Za-z_]\w*;$)"
# 3. Index files your branch adds (2.4).
git diff --name-only --diff-filter=A origin/dev... | grep -E '(^|/)index\.tsx?$'
# 4. The declaring file of a symbol (rule 1, 2.5). Replace <Symbol>; import from the file it prints.
git grep -nE "^export (const|function|async function|class|type|interface|enum) <Symbol>\b" -- app lib components utils hooks actions schemas types providers jobs emails
#    No output means it is exported through an `export { … }` list; search for the declaration instead:
git grep -nE "(function|const|class|interface|type|enum) <Symbol>\b" -- app lib components utils hooks actions schemas types providers jobs emails
# 5. Bare baseUrl specifiers (2.6).
git grep -nE "from ['\"](app|lib|components|types|utils|hooks|schemas|actions|providers|emails|jobs|assets)/" -- '*.ts' '*.tsx'
# 6. Three or more ../ (2.7).
git grep -nE "from ['\"](\.\./){3,}" -- app lib components utils hooks actions schemas types providers jobs emails
# 7. Route files imported as modules (2.8).
git grep -nE "from ['\"]@/app/.*/(page|route|layout)['\"]" -- app lib components utils hooks actions schemas types providers jobs emails
# 8. Imports into app/ from outside it, static and dynamic (2.9).
git grep -nE "(from|import\()\s*['\"]@/app/" -- lib components utils hooks actions schemas types providers jobs emails
# 9. Imports of a route-private folder (2.10). A hit is a defect when the importer is under a different route.
git grep -nE "from ['\"]@/app/.*/_(components|hooks|lib|data)/" -- app
```

Commands 1 and 5 to 9 print the older cases; a line your change adds is a defect. Command 3 prints nothing when the branch is clean, and every line command 2 prints must export a declaration of its own file. Only command 8 has a partial lint check (`folder-map.md` section 4); review checks the rest.

## Deprecated & Superseded Approaches

- **Re-exports kept "so importers keep working"** after a declaration moved (the comment above the `TONE_CLASS` line in `lib/dashboard/money-state.ts`). Move the importers instead.
- **A facade `index.ts` for each `lib/<domain>/` folder**, from an earlier plan (issue #1641, closed). The existing index files are mostly bypassed; #2018's module entry files replace the idea.
- **Bare `lib/…` and `types/…` specifiers** remain in a few files. They resolve only through `baseUrl` in `tsconfig.json`; the comment there says `baseUrl` goes once they are rewritten.
