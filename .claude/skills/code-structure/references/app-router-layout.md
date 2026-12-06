# Files under `app/`: route-private code, route groups and page URLs

What may sit next to a `page`, `layout` or `route` file, and how page URL segments are named. API routes are in `api-design.md`. Rendering, `loading.tsx` and status-code rules are in `.claude/skills/nextjs/SKILL.md`.

## 1. What `app/` is for

1. **`app/` holds routing files and code used by one route.** Next.js serves a folder only when it contains `page` or `route`, so other files beside them are not reachable by URL.
2. **Code used by two or more routes moves out of `app/`**: components to `components/<domain>/`, hooks to `hooks/`, helpers to `lib/<domain>/`, schemas to `schemas/`.
3. **Nothing outside `app/` imports from `app/`.** The `no-restricted-imports` block in `eslint.config.mjs` enforces this for `lib`, `components`, `hooks`, `types` and `schemas`. Follow it in `utils`, `actions`, `providers`, `jobs` and `emails` too, and for dynamic `import()`, which the rule does not see.

## 2. Route-private folders

1. **New route-private folders start with an underscore**: `_components`, `_hooks`, `_lib`. The underscore opts the folder out of routing and marks it private to the route. Models: `app/support/_components` and `app/enterprise/_components`.
2. **Only the route that owns a private folder imports from it.** Another route that needs the code is the signal to move it out of `app/` (section 1.2).
3. **Existing unprefixed folders stay as they are, and a new file for that route goes into the existing folder.** Folders such as `app/explore/components` are not renamed in passing; a rename changes every importer. Do not create `_components` beside an existing `components`.
4. **Use only these three names.** A type goes in the file that uses it or in `_lib`. Do not add `utils`, `helpers`, `services`, `adapters` or `types` folders under a route. `app/support/_data` is older; do not add another `_data`.
5. **A single file beside the route file is fine** when it is the only helper, for example the client half of a page named `*Client.tsx`.

## 3. Route groups

1. **A route group `(name)` exists for a layout or a loading boundary**, not for tidying files. The URL does not include it.
2. **`(index)` has one meaning here**: it holds an index page's `page.tsx` and `loading.tsx` so the skeleton does not wrap a sibling dynamic segment. Model: `app/explore/experts/(index)`. The rule and its tests are in the Next.js skill.
3. **Do not import from another route's group or dynamic segment.** Reaching into `app/dashboard/consultant/[consultantId]/(features)` from a different dashboard is a cross-route import; move the shared code out of `app/`.
4. **Two groups must not produce the same URL.**

## 4. Page URL segments

1. **Lowercase words, kebab-case when there are two.** Model: `app/auth/forgot-password`.
2. **Existing public URLs do not change.** `app/(pages)/contactus` and `app/auth/signin` keep their paths; a rename breaks links, emails and search results. A new page uses separate words.
3. **Dynamic segments are `[<resource>Id]`**, or a named non-id key such as `[slug]` or `[code]` when the value is not an id. One name per resource, as in `api-design.md` section 2.
4. **The segment name is the key in `params`, `useParams` and `generateStaticParams`.** Changing it changes every reader.

## 5. Server and client files

1. **`"use client"` is the first statement of the file** and sits on the smallest leaf that needs it.
2. **A module that reads secrets, Prisma or a vendor SDK starts with `import "server-only"`.** A client import of it then fails the build. A module that a `tsx` script or harness imports is the exception; see `constants-and-types.md` section 6.
3. **A file that client code imports holds no `process.env` read** other than `NEXT_PUBLIC_` values.

## 6. Verify

```bash
# Imports into app/ from outside it, including dynamic ones.
git grep -nE "(from|import\()\s*['\"]@/app/" -- lib components hooks utils actions providers jobs emails schemas types

# Files your branch adds under unprefixed kind-folders in a route. A hit in a folder that already existed on dev is allowed.
git diff --name-only --diff-filter=A origin/dev... -- app | grep -E '/(components|hooks|utils|helpers|lib|services|adapters|types)/' | grep -v '^app/api/'

# Imports that reach into another route's private folder (review each hit: the importer must sit under the same route).
git grep -nE "from ['\"]@/app/.*/_(components|hooks|lib|data)/" -- app
```

The first command should print only the known cases until they are fixed; a new line is a defect. The second prints only files added to folders that already existed.

## Deprecated & Superseded Approaches

- **Unprefixed `components`, `hooks` and `utils` folders under a route** are the older pattern and still the majority. New route-private folders use the underscore.
- **Run-together page segments** (`contactus`, `signin`, `signup`) are kept for their URLs. New pages separate words with a hyphen.
- **Importing a route's code from another route** exists in the dashboards and the support pages. Move the shared code out of `app/` when you touch it in a pull request made for that purpose, not in passing.
