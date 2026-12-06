# Constants and types: three levels, one declaration each

Where a constant or a type is declared, when it may be shared, and how it is imported. Names are in `naming.md`; import paths are in `imports-and-re-exports.md`; folders are in `folder-map.md`.

## 1. The three levels

| Level        | Use it when                                                                                                                            | Where it is declared                                           | Example                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------- |
| Local        | One file or one route uses it                                                                                                          | In that file, not exported; or in the route's `_lib`           | `BATCH_SIZE` in `jobs/billing/advance-program-cycles.ts` |
| Domain-owned | One domain gives it its meaning. Any folder may import it                                                                              | Exported once from the owner's file under `lib/<domain>/`      | `AUDIT_ACTIONS` in `lib/enterprise/audit-actions.ts`     |
| Global       | No domain owns it (a unit of time, a byte size, a default page size, a header set), or it is an entity shape that several domains read | `types/` for types. The planned `constants/` folder for values | `TConsultantProfile` in `types/consultant.ts`            |

1. **Start at the narrowest level that covers every user.** Do not create a shared file for one caller.
2. **When a user outside the level appears, move the declaration up one level** and repoint the importers. Never leave it in place and re-export it.
3. **Domain-owned is not private.** A route, a component or another domain imports `AUDIT_ACTIONS` straight from `lib/enterprise/audit-actions.ts`. Sharing a value does not make it global.
4. **Inside a domain, a constant lives in the file whose code gives it meaning**, or in a topic-named file of that domain. `lib/payments/constants.ts` and `lib/referrals/constants.ts` already exist; keep using them for those domains.

## 2. Entry rules for the global level

A declaration enters `types/` or the planned `constants/` only when all four hold:

1. **Two or more domains use it.**
2. **It is safe to import from client code**: no `process.env`, no server SDK value, no import from `lib/` or `app/`.
3. **A type is derived from Prisma** when a model exists, and is imported with `import type`. A Zod-inferred type stays beside its schema (section 3).
4. **The file holds one topic and is not an `index.ts`.**

If one rule fails, the declaration stays with its owner under `lib/<domain>/`. Keep the global level small.

## 3. Where types go today

1. **Cross-domain entity shapes go in `types/`, derived with `Prisma.<Model>GetPayload`.** Models: `types/consultant.ts`, `types/appointment.ts`, `types/consultee.ts`. Do not hand-write an interface that repeats a Prisma model.
2. **A Zod-derived type is declared beside its schema** with `z.infer` and exported from the schema file. Model: `schemas/moderation.ts`. Do not copy it into `types/`.
3. **A domain's own types stay in the domain**, in the file that uses them, in a `-types.ts` file (`lib/explore/organisation-types.ts`) or in the domain's `types.ts` (`lib/support/types.ts`).
4. **A type that another file imports is not declared in a `.tsx` file.** Declare it in a `.ts` file under `lib/<domain>/`, `schemas/` or `types/` and import it into the component. The one exception is a component's own props type, which callers that render the component may import (`NavLinkProps` in `components/ui/NavLink.tsx`). Counter-example: `SecurityEvent` is declared in `emails/auth/SecurityEventEmail.tsx` and used by `lib/auth/security-email.ts`.
5. **Import types with `import type`**, or with an inline `type` marker in a mixed import.
6. **No `T` or `I` prefix on a new type.** `TAppointment` and `IConsultantCardData` are older names; they keep them until the file moves (`naming.md` section 3).
7. **`.d.ts` files are for ambient declarations only.** Three exist: `index.d.ts` (image module declarations), `types/razorpay.d.ts` and `types/stream-chat.d.ts`. Do not add a `.d.ts` for ordinary types.
8. **No functions or constants in `types/`.** `flattenOrgDetails` in `types/org-details.ts` is an older exception.

## 4. Where constants go today

1. **Owner-less values go in `constants/` (planned).** The folder does not exist yet. Its own pull request creates it with one topic file each for time (`DAY_MS`, `HOUR_MS`, `MINUTE_MS`), size (`MB`), pagination (default page sizes) and HTTP (shared header sets such as no-store), and replaces the private copies.
2. **Until then, do not create `constants/` in a feature pull request.** If an export with the same value already exists where your file may import it, import it (section 5). If none exists, keep the private copy. A new file may declare a private copy of an owner-less value when no export in its own domain has it; that is the one allowed new duplicate until `constants/` exists.
3. **These stay with their owner; import them, never restate them:**

   | Constant                        | Declared in                       |
   | ------------------------------- | --------------------------------- |
   | `AUDIT_ACTIONS`                 | `lib/enterprise/audit-actions.ts` |
   | `EMAIL_BUDGET_MS`, `SENDERS`    | `lib/email/config.ts`             |
   | `NOVU_WORKFLOWS`                | `lib/novu/workflows.ts`           |
   | `SCHEDULING_INTERVAL_MS`        | `lib/appointments/occurrences.ts` |
   | `STREAM_CALL_TYPE`              | `lib/stream/call-cid.ts`          |
   | `MEMBER_ROLE_LABEL`             | `lib/labels/org-labels.ts`        |
   | `SUPPORT_EMAIL`, `COMPANY_INFO` | `lib/company.ts`                  |
   | `SUPPORTED_CURRENCIES`          | `lib/currency-codes.ts`           |

4. **A constant that another file imports is not declared in a `.tsx` file.** Put it in `lib/<domain>/`.
5. **Do not give an imported constant a second name.** `export const Y = ImportedX` is banned in `imports-and-re-exports.md`.

## 5. One declaration per constant

Search before you declare, by name and by value. `86_400_000`, `24 * 60 * 60 * 1000` and `24 * HOUR_MS` are the same number. The 30-minute scheduling slot is already `SCHEDULING_INTERVAL_MS`.

```ts
// lib/stream/recording-retention.ts today: a private copy.
const DAY_MS = 24 * 60 * 60 * 1000;

// Fix available today: lib/stream/channel-lifecycle.ts, in the same domain, exports the same value.
import { DAY_MS } from "@/lib/stream/channel-lifecycle";

// Planned, once constants/ exists: every file imports the one global declaration.
import { DAY_MS } from "@/constants/time";
```

1. **In a file you are editing, replace a private copy with the existing export** when the two values are equal and the exporting file is importable from yours (section 6). This is an in-file fix under `clean-as-you-touch.md`.
2. **Do not reach into another domain's internals for a generic unit.** `DAY_MS` in `lib/booking/allocation/search/constants.ts` belongs to the allocation search; a payments file does not import it. That copy waits for `constants/`.
3. **Derive, do not restate.** A value computed from a canonical constant imports it and computes: a two-slot session is `2 * SCHEDULING_INTERVAL_MS`, not a second literal.

## 6. Client-safe and server-only

1. **A constants or types file that client code imports reads no `process.env`** (other than `NEXT_PUBLIC_` values), and imports no Prisma client, vendor SDK or `server-only` module. Models with no imports at all: `lib/company.ts`, `lib/currency-codes.ts`, `lib/ui/tone.ts`.
2. **A type-only import does not break client safety.** `lib/enterprise/audit-actions.ts` uses `import type` from `@prisma/client`.
3. **Values that need a secret, an environment read or the database go in a file that starts with `import "server-only"`.** A client import of it then fails the build. Exception: a module that a `tsx` script or harness under `scripts/`, `tests/` or `prisma/` imports, directly or through other modules, carries no marker, because outside Next.js the package throws when it loads. Model: `lib/data/consultant-experience.ts`.
4. **When one topic needs both, split it into two files.** The client-safe file holds the constants and types; the server file imports them. Model: `lib/time/viewer-zone.ts` and `lib/time/viewer-zone-server.ts`.
5. **Every file in `types/` and the planned `constants/` is client-safe.** This is entry rule 2.

## 7. Verify

```bash
# 1. Is this constant already declared? Replace <NAME>.
git grep -nE "^(export )?const <NAME>\b" -- app lib components utils hooks jobs schemas

# 2. Same value under any name (one-day example; adapt the number).
git grep -nE "^(export )?const [A-Z_]+ = (24 \* 60 \* 60 \* 1000|86_?400_?000);" -- app lib components utils hooks jobs | head -20

# 3. Constants and non-props types your branch exports from component files.
git diff origin/dev... -- '*.tsx' | grep -E "^\+export (const [A-Z][A-Z0-9_]+ |type |interface )"

# 4. A file meant to be client-safe: prints nothing when it is. Replace <file>.
git grep -nP "process\.env\.(?!NEXT_PUBLIC_)|server-only|from ['\"]@/lib/prisma['\"]" -- <file>

# 5. types/ files that import lib/ or app/ (entry rule 2).
git grep -nE "from ['\"]@/(lib|app)/" -- types

# 6. Types imported from types/ without `import type`.
git grep -nE "^import \{[^}]*\} from ['\"]@/types/" -- app lib components hooks utils | grep -v "type "

# 7. New T- or I-prefixed types in your branch.
git diff origin/dev... | grep -E "^\+export (type|interface) [TI][A-Z][a-z]"

# 8. Declaration files: prints exactly the three named in section 3.
git ls-files '*.d.ts'
```

Commands 2, 5 and 6 print older cases; a line your change adds is a defect. Commands 3 and 7 print nothing when the branch is clean, apart from props types. No lint rule checks any of this; review does.

## Deprecated & Superseded Approaches

- **A private copy of a duration, size or page-size constant in each file** is the older pattern. New code imports an existing declaration when one is importable (section 4).
- **`T` and `I` type prefixes** remain in `types/` and a few other files. New types carry no prefix.
- **Types exported from component and email-template files for code that does not render them** (for example `SecurityEvent`) remain. New shared types go in `.ts` files.
