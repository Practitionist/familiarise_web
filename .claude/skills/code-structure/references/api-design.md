# API design: routes under `app/api`

The contract for HTTP routes: URL shape, path and query parameters, methods, request and response bodies, errors, pagination and change rules. Auth guards are in `docs/api/auth-helpers.md`. Runtime, caching and middleware rules are in `.claude/skills/nextjs/SKILL.md`.

Each rule is marked **Current** (a named helper already does it; use the helper) or **New routes** (applies to routes added or reshaped from now on). No existing route is renamed by this contract. Renames, the shared route wrapper and the merge of duplicate roots are planned work in issue #1203.

## 1. URL shape

1. **Collections are plural, kebab-case nouns** — New routes. Model: `app/api/support/cases/[caseId]`. Every static segment in the tree is already lowercase or kebab-case; keep it that way.
2. **No new routes under the singular roots** `app/api/user` and `app/api/consultant` — New routes. Their plural twins are `app/api/users` and `app/api/consultants`; add there.
3. **The signed-in user is `me`** — New routes. Use `/api/users/me/…` and read the identity from the session. Do not put the caller's own id in the path.
4. **Nest only when the child cannot exist without the parent**, and use at most two dynamic segments — New routes. A resource with its own id that is looked up directly gets a top-level collection.
5. **One name per resource across folders.** If the area is `support` under `lib/`, the route root is `support`.

## 2. Path parameters

1. **`[<resource>Id]` in camelCase, never a bare `[id]`** — New routes. Model: `[appointmentId]`, `[caseId]`, `[orgId]`. A value that is not an id takes a named key, as in `app/api/cleanup/[job]`.
2. **One parameter name per resource across the whole tree** — New routes. A webinar plan is `[webinarPlanId]` wherever it appears, as in `app/api/plans/webinars/[webinarPlanId]`. Do not copy the generic names in `app/api/collaborations/webinar/[planId]/[id]`.
3. **The router enforces two limits** — Current. A name may not repeat within one path, and two dynamic folders at the same position must use the same name. A bare `[id]` breaks as soon as a second `[id]` is nested under it.
4. **Parse path parameters with Zod** — Current: `parseRouteParams` in `lib/api/support-http.ts` answers 400 with code `INVALID_ID`. It reports under the support subsystem tag; that is accepted for other routes until a shared helper exists.

## 3. Methods and actions

1. **Standard methods first** — New routes. `GET` reads, `POST` creates, `PATCH` updates part of a resource, `PUT` replaces the whole resource, `DELETE` removes it.
2. **One route file never gives `PUT` and `PATCH` unrelated meanings** — New routes.
3. **An operation that is not create, read, update or delete is `POST` to one trailing verb segment** — New routes. Model: `app/api/appointments/[appointmentId]/cancel`. One verb, kebab-case if two words, no nouns glued on.
4. **A variant of a read is a query parameter, not a path segment** — New routes. Counter-examples that exist today: `app/api/bookings/classes/crud-with-plan` and `app/api/scheduling/request-for-approval`.
5. **`GET` never changes state.**

## 4. Query parameters

1. **camelCase** — Current practice.
2. **Parse the query with Zod**, the same as a body — Current rule in `.claude/skills/nextjs/SKILL.md` section 4.
3. **Standard names** — New routes:

| Purpose             | Name                   | Not                      |
| ------------------- | ---------------------- | ------------------------ |
| Free-text search    | `search`               | `q`, `term`, `query`     |
| Date range          | `startDate`, `endDate` | `from`, `to`, `dateFrom` |
| Filter by state     | `status`               |                          |
| Ordering            | `sort`                 |                          |
| Page size           | `limit`                | `perPage`, `pageSize`    |
| Position            | `cursor`, or `page`    | `offset`, `skip`         |
| Optional extra data | `include<Thing>=true`  | A second route           |

`PaginationQuerySchema` in `lib/enterprise/validators.ts` reads `page` and `pageSize` for the enterprise lists. It keeps its names; do not copy `pageSize` into new routes.

## 5. Request and response bodies

1. **JSON properties are camelCase and match the Prisma field names** — Current practice. Do not rename a field on the wire.
2. **Timestamps are RFC 3339 strings in UTC, named `…At`** — Current practice.
3. **Money is an integer number of paise, in a property named `…Paise`** — New routes; `amountPaise` is the model. Never send rupees as a decimal. Where the Prisma field has no suffix (`Payment.amount`), a new response names it `amountPaise`; this is the one case where the wire name differs from the Prisma name.
4. **Enum values are the Prisma values**, for example `SUCCEEDED` — Current practice.
5. **Identifiers are `id` on the resource itself and `<resource>Id` when referring to another resource.**
6. **A new success body is `{ data, meta? }`** — New routes. The top level is always an object, never a bare array.
7. **Types come from the schema**: `z.infer` for inputs, and a Prisma payload type or a hand-shaped return type for outputs. Never send a whole Prisma row to the client when it carries fields the viewer must not see.

## 6. Errors and status codes

1. **The error body is `{ error, code, detail?, errorId? }`** — New routes, and partly current (item 4). `error` is a sentence that is safe to show the user. `code` is a stable `UPPER_SNAKE` string that clients branch on. `detail` is for developers (for example Zod issues). `errorId` is the Sentry event id when one was recorded.
2. **The client reads this shape** — Current: `apiErrorSchema` (`error`, `code` and `detail`, each optional), `errorMessageFromBody` and `ApiResponseError` in `lib/fetch-helpers.ts`. A nested or renamed error body breaks them.
3. **Use the helpers; do not hand-build an error response** — Current:
   - Throw a `Refusal` from `lib/errors/refusal.ts` for an outcome the code anticipated. It carries `code`, the status and the user's sentence.
   - Return `apiError(...)` from `lib/errors/api-error.ts` in the route's `catch`. For a `Refusal` it answers `error`, `code` and the refusal's status. For any other error it answers `error` and `errorType` (the error class) and no `code`; throw a `Refusal` when the client must branch on a code.
   - On the support surface, use `supportError` from `lib/api/support-http.ts`, which answers `error`, `code` and `detail`.
4. **Three helpers do not send `code` yet**: `parseRequestBody` on a schema failure (section 9), the 400s that `withIdempotency` answers itself, and `apiError` for an error that is not a `Refusal`. Do not copy their bodies into new code.
5. **Status codes** — Current practice:

| Status | Use                                                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------------------------- |
| 200    | Success with a body                                                                                                             |
| 201    | A resource was created                                                                                                          |
| 204    | Success with no body                                                                                                            |
| 400    | The request failed parsing or schema validation                                                                                 |
| 401    | Not signed in                                                                                                                   |
| 403    | Signed in, not allowed                                                                                                          |
| 404    | No such resource, or not visible to this caller                                                                                 |
| 409    | The resource is in a state that refuses the operation (the default for a `Refusal`)                                             |
| 422    | Only where an existing contract uses it, such as a reused idempotency key (`IDEMPOTENCY_KEY_REUSED`). Not for schema validation |
| 429    | Rate limited; send `Retry-After`                                                                                                |
| 503    | Temporarily unable; send `Retry-After`                                                                                          |

## 7. Pagination

1. **Every list is paginated from the day it ships** — New routes. Adding pagination later breaks callers.
2. **A feed or list that grows uses a cursor**: `?cursor=&limit=`, answered with `meta: { nextCursor, hasMore }` — New routes. The cursor is opaque to the client.
3. **An operator table that needs page jumps may use an offset**: `?page=&limit=`, answered with `meta: { page, limit, total }` — New routes.
4. **Cap `limit` on the server** and coerce a larger value down.

## 8. Idempotency

1. **A new `POST` that moves money and has no natural unique key wraps its work in `withIdempotency`** from `lib/api/idempotency.ts` — Current helper. It reads the `Idempotency-Key` header, and a repeated key replays the first answer.
2. **Where a unique column already dedupes the write, use that instead.** The helper's header comment lists the routes that do this on purpose.
3. **Inside `withIdempotency`, validate the body the helper passes to your handler** with `parseRequestBody(schema, body)`. The helper has already read the request, so `parseJsonRequest` cannot read it again.

## 9. Validation

1. **Parse body, query and path parameters with Zod before use** — Current rule (`AGENTS.md` §4.1). Helpers: `parseJsonRequest` and `parseRequestBody` in `lib/api/parse.ts` answer 400 for malformed JSON or a failed schema. A schema failure answers `{ error, issues }` with no `code`; pass `{ code: "VALIDATION_FAILED" }` as the `errorExtra` argument so the body carries one.
2. **A schema used by one route sits in that route file; a schema shared with a form or another route sits under `schemas/`.**
3. **Name it `CreateThingSchema`** and derive the type with `z.infer` (see `naming.md`).

## 10. Versioning and change

1. **No version prefix** — New routes. Do not add `/api/v1`.
2. **A change to a route that has callers is additive**: new optional fields and new optional parameters only.
3. **A breaking change is a new route.** Move the callers, then delete the old route. For callers inside this repo, do not leave a redirect or an alias behind (`AGENTS.md` §1.2). A route that a released mobile build calls stays until that build is retired.
4. **Before changing a route, find its callers across the whole repository**, not only `app/`: `git grep -nE "/api/<static prefix>" -- .`. Callers build URLs with template literals, so search on the static prefix and read the hits. Check `middleware.ts`, `next.config.mjs` and `netlify/` by name. Callers outside this repository, such as the mobile app, are not found this way.

## 11. Route Handler or Server Action

1. **Anything a mobile app, a webhook, a cron or a third party calls is a Route Handler.**
2. **A Server Action is for a mutation from a web-only form** (`actions/`, file suffix `.action.ts`).
3. **Both call one function under `lib/`.** The handler or action parses, authorises, calls that function and shapes the response. Business rules do not live in the route file.

## 12. What does not belong under `app/api`

1. **No shared helper module that code outside `app/` imports.** `app/api/webhooks/utils.ts` is imported from `lib/` today; do not add another. Put shared logic under `lib/<domain>/`.
2. **Never import a `route.ts` file from another file.** Extract the shared function to `lib/` and call it from both.

## 13. Verify

```bash
# A bare [id] or a singular root in routes your branch adds.
git diff --name-only --diff-filter=A origin/dev... -- app/api | grep -E '/\[id\]/|^app/api/(user|consultant)/'

# Hand-built error bodies in lines your branch adds (one-line and wrapped forms).
git diff origin/dev... -- app/api | grep -nE '^\+\s*(return )?(NextResponse\.json\(\s*)?\{\s*error:'

# Query parameter names outside the standard set, in added lines.
git diff origin/dev... -- app/api | grep -nE "^\+.*searchParams\.get\(['\"](q|term|query|from|to|perPage|pageSize|offset|skip)['\"]\)"
```

A hit needs review; no hit is not proof, because a pattern cannot see every form. No lint rule checks these today; review does.

## Deprecated & Superseded Approaches

- **A nested error object** (`{ error: { code, message, details } }`) from issue #1203 is replaced by the flat body in section 6, which the client schema reads.
- **The target path list in issue #1203** names roots that no longer exist (`slots`, `support-tickets`). The surfaces are `app/api/scheduling` and `app/api/support`.
- **Many per-job cleanup routes** were replaced by the single `app/api/cleanup/[job]` route; do not add a route per job (`AGENTS.md` §1.1).
- **Bare `[id]` parameters, the `user` and `consultant` roots, compound path names and mixed pagination names** remain in older routes. Do not copy them. They change under issue #1203, not in passing.
