# Naming: files, folders and identifiers

How to name a file, a folder, a type, a constant, a schema, a hook and a server action. URL segments and path parameters for `app/api` are in `api-design.md`. Page URL segments and route-private folders are in `app-router-layout.md`.

## 1. Files

| Kind                                   | Rule                                                                              | Follow this example                 | Do not copy                           |
| -------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------- |
| Any `.ts` file                         | kebab-case                                                                        | `lib/time/display.ts`               | `lib/scheduling/allocationService.ts` |
| Component `.tsx` file                  | PascalCase, named after the component it exports                                  | `components/ui/NavLink.tsx`         |                                       |
| shadcn primitive under `components/ui` | Keep the generated kebab-case name                                                | `components/ui/alert-dialog.tsx`    |                                       |
| Hook file                              | `use-x.ts`, exporting `useX`                                                      | `hooks/use-hydrated.ts`             | `hooks/useCurrency.ts`                |
| Server action file                     | `<topic>.action.ts`, starting with `"use server"`                                 | `actions/onboarding-gate.action.ts` |                                       |
| Next.js route files                    | The framework's names: `page`, `layout`, `route`, `loading`, `error`, `not-found` |                                     |                                       |

Suffixes already in use stay as they are: `-schema.ts`, `-types.ts`, `-service.ts`, `*Client.tsx` for the client half of a page, `.action.ts`, `.test.ts`, `.test.tsx` and `.db.test.ts`. Do not introduce dot suffixes such as `.schema.ts`, `.types.ts` or `.constants.ts`.

A file name describes its content. Avoid `utils.ts`, `helpers.ts` and `common.ts` for new files; name the topic (`cycle-engine.ts`, not `utils.ts`).

## 2. Folders and subfolders

1. **Lowercase; kebab-case when two words are needed.** Prefer one word. `schemas/slotAllocation` is the one camelCase folder; do not copy it.
2. **A folder that holds many items of one kind is plural**: `hooks`, `components`, `schemas`, `types`, `emails`. A folder named for an area or a role is singular: `lib`, `app`, `prisma`.
3. **Never create a twin of an existing folder.** A twin is the singular or plural of an existing name, or an abbreviation of it. `emails/orgs` beside `emails/organizations`, and `components/schedule` beside `components/scheduling`, are twins that exist today. Put new files in the larger folder of the pair: `emails/organizations` and `components/scheduling`.
4. **A domain keeps one name across folders.** If the domain is `support` in `lib/`, it is `support` in `components/`, `emails/` and `app/api/`.
5. **No kind-folders nested inside a feature under `components/`** for new code. A hook goes to `hooks/`; a service goes to `lib/<domain>/`.
6. **Under `app/`, the folder name is the URL.** See `app-router-layout.md` and `api-design.md`.

## 3. Identifiers

| Kind                  | Rule                                                                  | Example                                                                                                                               |
| --------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Module-level constant | `UPPER_SNAKE_CASE`                                                    | `SCHEDULING_INTERVAL_MS`                                                                                                              |
| Type, interface       | PascalCase. No `T` or `I` prefix on new types                         | `ConsultantProfile`, not `TConsultantProfile`                                                                                         |
| Component props       | `<Component>Props`                                                    | `NavLinkProps`                                                                                                                        |
| Function, variable    | camelCase                                                             | `parseJsonRequest`                                                                                                                    |
| Hook                  | `use` followed by a capital letter (a React requirement)              | `useHydrated`                                                                                                                         |
| Zod schema            | PascalCase with a `Schema` suffix; the inferred type drops the suffix | `CreateReportSchema` in `schemas/moderation.ts`. For a new one: `type CreateThing = z.infer<typeof CreateThingSchema>` (illustrative) |
| Server action         | `<verb><Noun>Action`                                                  | `completeOnboardingGateAction`                                                                                                        |
| Acronym in a name     | Written as a word                                                     | `Api`, `Id`, `Url`, `Sso`, `Pdf`, `Dto`                                                                                               |
| Enum value            | The Prisma value, unchanged                                           | `SUCCEEDED`                                                                                                                           |

Existing `T`-prefixed types such as `TConsultantProfile` in `types/consultant.ts` keep their names until the file is moved; do not rename them in passing, because every importer changes.

Use the Prisma model names for domain words (appointment, occurrence, availability window, meeting, trial).

## 4. When the rules apply

1. **New files and folders follow the rules.**
2. **An existing file takes its correct name when it moves** to another folder. One rename, at move time.
3. **Do not rename a file only to change its casing.** A rename changes every importer, and three things break without a type error: `jest.mock("@/…")` strings, tests that read source files by path, and paths cited in `docs/` and `.claude/skills/`.

## 5. Verify

```bash
# New .ts files whose name is not kebab-case, or that use a dot suffix other than the ones in section 1.
git diff --name-only --diff-filter=A origin/dev... -- '*.ts' | grep -vE '(^|/)[a-z0-9]+(-[a-z0-9]+)*(\.(action|config|d|test|db\.test))?\.ts$'

# New hook files that are not use-x.ts.
git diff --name-only --diff-filter=A origin/dev... | grep -E '/use[A-Z][A-Za-z0-9]*\.tsx?$'

# Folder names on the path of added files that are not lowercase or kebab-case (route syntax excluded).
git diff --name-only --diff-filter=A origin/dev... | sed -n 's|/[^/]*$||p' | tr '/' '\n' | sort -u | grep -vE '^(\[.*\]|\(.*\)|@[a-z]+|\.?_?[a-z0-9]+(-[a-z0-9]+)*|__tests__|__mocks__)$'
```

Each command prints nothing when the branch is clean. The third also prints older names on the path, such as `slotAllocation` and `seedFiles`, when a file is added under them. No lint rule checks file or folder names today; review does.

## Deprecated & Superseded Approaches

- **`useX.ts` hook file names** are the older majority under `hooks/`. New hooks use `use-x.ts`.
- **`T` and `I` prefixes** (`TAppointment`, `IApiErrorOptions`) appear in older files. New types carry no prefix.
- **camelCase Zod schema names** appear beside PascalCase ones under `schemas/`. New schemas use PascalCase.
- **`DTO` in capitals** appears in a few identifiers. New names use `Dto`.
