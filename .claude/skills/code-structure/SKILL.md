---
name: code-structure
description: Where code goes and what it is called in this repo — the three placement levels for constants, types, hooks, schemas and helpers (local, domain-owned, global), what each top-level folder is for today and where the planned module layout sends it, file, folder and identifier naming (kebab-case .ts files, PascalCase component files, use-x hook files, Zod schema and server action names), the banned import and re-export patterns (export *, pass-through re-exports, rename aliases, new index.ts barrels, bare baseUrl specifiers), route-private folders and route groups under app/, the HTTP API contract for app/api (plural kebab-case paths, resource-specific path parameters, action routes, query and JSON casing, the success and error envelopes, pagination, status codes, idempotency keys), and the clean-as-you-touch rule that fixes existing structure defects in the files a pull request already edits. Use when adding, naming or moving a file, folder, constant, type, hook, schema, server action or API route; when an import goes through an index file or a re-export; when reviewing a pull request for structure; or when the user says "where does this go", "folder structure", "naming convention", "barrel", "re-export", "duplicate constant", "global types", "API design", "route naming" or "clean up as you go".
---

# Code structure

Rules for where code lives, what it is called, how it is imported and how API routes are shaped. Every rule names what checks it. Where nothing checks it automatically, the check is review.

This skill does not repeat its neighbours. For rendering, caching, `loading.tsx` and status codes on pages, read `.claude/skills/nextjs/SKILL.md`. For which auth guard a route uses, read `docs/api/auth-helpers.md`. For how to write docs, read `.claude/skills/documentation/SKILL.md`. Money, booking and cron rules stay in their nested `AGENTS.md` files.

**Status.** The target layout (domain modules, a platform layer and a shared kernel) is tracked in issue #2018 and is planned, not built: none of its folders exist. The rules here apply to the folders that exist today and are written so that the later moves stay small. The reasoning and the alternatives are in `docs/decisions/2026-12-06-code-structure-and-api-conventions.md`.

| Reference                              | Read it when                                                              |
| -------------------------------------- | ------------------------------------------------------------------------- |
| `references/folder-map.md`             | You add a file and need the folder, or you are unsure who may import whom |
| `references/naming.md`                 | You name a file, folder, type, constant, schema, hook or server action    |
| `references/constants-and-types.md`    | You add or reuse a constant or a type                                     |
| `references/imports-and-re-exports.md` | An import goes through an index file, a re-export or a relative path      |
| `references/app-router-layout.md`      | You add files under `app/` that are not `page`, `layout` or `route`       |
| `references/api-design.md`             | You add or change a route under `app/api`                                 |
| `references/clean-as-you-touch.md`     | You edit a file that already has structure defects                        |

## 1. Where does it go

```text
New constant, type or helper (hooks and schemas: rule 5 below)
├─ used by one file              → keep it in that file, not exported
├─ used under one route          → app/<route>/_lib, _hooks or _components
├─ owned by one domain           → lib/<domain>/, declared once, imported from anywhere
└─ owned by no domain, or an entity shape several domains read
                                 → types/ for types; the planned constants/ folder for values
```

1. **Start at the narrowest level that covers every user.** Do not create a shared file for one caller.
2. **When a user outside the level appears, move the declaration up one level.** Never leave it where it was and re-export it.
3. **The global level has entry rules.** A file there is used by two or more domains, is safe to import from client code (no `process.env`, no server SDK, no import from `lib/` or `app/`), holds one topic, and is never an `index.ts`. A type there is derived from Prisma when a model exists and is imported with `import type`.
4. **One declaration per constant.** Before declaring `DAY_MS`, a page size or a header set, search for an existing export and import it. For a value that has no export yet, see section 4 of `references/constants-and-types.md`.
5. **Tie-breaks.** A Zod schema used by two or more files goes in `schemas/<topic>.ts`. A client hook used by two or more routes goes in `hooks/` (`hooks/<domain>/` when a domain owns it); add no new hooks under `lib/`. A helper with no owning domain goes in a topic folder under `lib/`, such as `lib/time`, never in `utils/`.

Details and examples: `references/constants-and-types.md` and `references/folder-map.md`.

## 2. Naming

- `.ts` files are kebab-case. Component `.tsx` files are PascalCase, except under `components/ui`, which keeps the shadcn kebab-case names.
- Hook files are `use-x.ts` and export `useX`.
- Folders are lowercase, kebab-case when two words are needed. A folder that holds many of one kind is plural. Never add a singular or abbreviated twin of an existing folder.
- Constants are `UPPER_SNAKE_CASE`. Types are PascalCase with no `T` or `I` prefix. Acronyms are words: `Api`, `Id`, `Url`, `Dto`.
- Zod schemas are `CreateUserSchema`, and the inferred type is `CreateUser`. Server actions are `<verb><Noun>Action` in `<topic>.action.ts`.
- These rules apply to new files and to a file when it moves. Do not rename a file only to change its casing.

Full table: `references/naming.md`.

## 3. Imports and re-exports

- Import a symbol from the file that declares it. One symbol has one import path.
- Banned in new code: `export * from`, a pass-through `export { x } from`, a rename alias (`export const Y = ImportedX`), and a new `index.ts` barrel. `AGENTS.md` §1.2 already bans re-export shims for internal callers.
- Imports use `@/…`. A same-folder import may use `./`, and one or two `../` are allowed inside one domain or route folder. Bare `lib/…` specifiers and three or more `../` are defects.
- `lib` never imports `components`, `hooks`, `actions` or `app`. Nothing imports `scripts/`. Never import a `page`, `route` or `layout` file as a module.

Patterns, fixes and commands: `references/imports-and-re-exports.md`.

## 4. Files under `app/`

- Code used by one route sits in that route, in `_components`, `_hooks` or `_lib`.
- Code used by two or more routes moves out of `app/`.
- A route group `(name)` is for a layout or loading boundary, not for tidying.

Details: `references/app-router-layout.md`.

## 5. API routes

- Paths are plural kebab-case nouns. Path parameters are `[<resource>Id]`, one name per resource.
- Standard methods first. Otherwise `POST` to one trailing verb segment.
- Query parameters and JSON properties are camelCase.
- Error bodies are `{ error, code, detail?, errorId? }`; throw a `Refusal` so the body carries `code`. New success bodies are `{ data, meta? }`.
- No version prefix. Changes to a route that has callers are additive.

The full contract, and which parts describe today's helpers: `references/api-design.md`.

## 6. Clean as you touch

1. New and changed code follows every rule in this skill.
2. In each file your change already edits, also apply the in-file fixes listed in `references/clean-as-you-touch.md` (duplicate constant, indirect import, bare or deep specifier, duplicate local type, unused export).
3. No file renames, no file moves, no route path changes, no edits to files the change does not otherwise touch. Stop at about 40 changed lines of clean-up. Under `lib/payments/` and `prisma/`, only import-path fixes.
4. Put the fixes in their own commit titled `chore(structure): …` and list them in the pull request body under "Structure fixes". If you made none, say why in one line.
5. Anything larger goes to issue #2191, not into the pull request.

There is no quota and no script. Review is the check.

## 7. Checklist before a pull request

1. **Placement.** Is every new constant, type, hook and helper at the narrowest level that covers its users? Did anything move up instead of being re-exported?
2. **Duplicates.** Did you search for an existing export before declaring a constant or a type (first command below)?
3. **Names.** Do new files, folders, schemas and actions follow section 2? No casing-only renames?
4. **Imports.** Do the second and third commands below print no line your change added?
5. **API.** Does a new route follow section 5? Are body, query and path parameters parsed with Zod? Does the error body carry `code`?
6. **Clean-up.** Are the structure fixes in their own commit and listed in the pull request body?
7. **Docs.** If the change moves or renames a path this skill cites, edit the skill in the same pull request, then run `npx tsx scripts/ci/check-docs-drift.ts`.
8. **Verify.** `npx tsc --noEmit`, `npm run lint`, `npm run format:check` and the targeted Jest suites.

```bash
# 1. Is this constant already declared somewhere?
git grep -nE "const <NAME>\b" -- app lib components utils hooks jobs schemas

# 2. export * statements
git grep -nE "^\s*export \* from" -- app lib components utils hooks actions schemas

# 3. bare baseUrl specifiers
git grep -nE "from ['\"](app|lib|components|types|utils|hooks|schemas|actions|providers|emails|jobs|assets)/" -- "*.ts" "*.tsx"
```

## 8. What checks each rule

| Rule                                                                                        | Checked by                                                                                                                                                              |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib`, `components`, `hooks`, `types` and `schemas` do not import `app/`                    | The `no-restricted-imports` block in `eslint.config.mjs`. It does not cover `utils`, `actions`, `providers`, `jobs` or `emails`, and it does not see dynamic `import()` |
| Server-only code does not reach the client                                                  | `import "server-only"` fails the build when a client file imports the module                                                                                            |
| A path parameter name is not repeated in one path, and sibling dynamic folders share a name | The Next.js router refuses to build the route table                                                                                                                     |
| No inline lint or TypeScript escapes                                                        | `noInlineConfig` and `ban-ts-comment` in `eslint.config.mjs`                                                                                                            |
| Paths cited in this skill exist                                                             | `scripts/ci/check-docs-drift.ts` (warn-only; it reads prose, not code blocks)                                                                                           |
| Everything else in this skill                                                               | Review: the author's checklist above, CodeRabbit, and the reviewing agent                                                                                               |

## Deprecated & Superseded Approaches

- **Earlier reorganisation plans** (issues #1641, #1552, #869, #733 and #1332) are closed and replaced by #2017 and #2018. Do not introduce `src/`, per-layer import aliases or an `infra/<vendor>` layer from them.
- **A nested error object** (`{ error: { code, message } }`), proposed in issue #1203, is replaced by the flat body that the client schema `apiErrorSchema` reads.
- **`useX.ts` hook file names, `T` and `I` type prefixes and `export *` barrels** remain in older files. Do not copy them. They change when the file moves or in a pull request made for that, not under section 6.
