# Id strategy

How to choose and mint primary keys for a Postgres application, and the traps
when the choice changes. Portable: nothing here depends on this repository. The
repository's own choice is in `this-repo.md`, section "Row ids".

## Pick the key type

| Key                           | Size     | Insert locality                      | Opaque                         | Use it when                                                                                         |
| ----------------------------- | -------- | ------------------------------------ | ------------------------------ | --------------------------------------------------------------------------------------------------- |
| `bigint` identity             | 8 bytes  | Best: always the right edge          | No: enumerable, reveals volume | One database assigns every id, ids never leave it, and the table is narrow and huge                 |
| UUID version 7                | 16 bytes | Good: right edge, by millisecond     | Shows its creation millisecond | Ids are minted before the insert, cross systems or URLs, or come from several writers (the default) |
| UUID version 4                | 16 bytes | Poor: random leaf, page splits       | Yes: 122 random bits           | The value is a secret: a token, nonce, idempotency key or bearer link                               |
| ULID                          | 16 bytes | Good                                 | Shows time                     | Avoid: same idea as v7 without the standard or the native type                                      |
| cuid, cuid2, nanoid (as text) | 21–25 B  | cuid2 and nanoid random; cuid1 rough | Mostly                         | Avoid: no native type, larger keys, every foreign key pays the width                                |

Store a UUID in the native `uuid` type (16 bytes), never in `text` (37 bytes
with its header), so every primary key, foreign key and index entry is under
half the size. RFC 9562 section 6.13 says the same.

## The UUID versions in one table

RFC 9562 (May 2024) replaced RFC 4122. Four bits hold the version, two the variant (`10`).

| Version | Contents                                                     | Notes                                                       |
| ------- | ------------------------------------------------------------ | ----------------------------------------------------------- |
| 1       | 60-bit timestamp since 1582, clock sequence, node id (a MAC) | Leaks the host; the time fields are not in sort order       |
| 3, 5    | MD5 or SHA-1 of a namespace and a name                       | Deterministic; for ids derived from a name, never for rows  |
| 4       | 122 random bits                                              | Unguessable                                                 |
| 6       | Version 1 reordered to sort                                  | Legacy; the RFC prefers 7                                   |
| 7       | 48-bit Unix milliseconds, then 74 bits of counter and random | Sorts by creation; the RFC's recommended time-based version |
| 8       | Vendor-defined layout                                        | Only with a documented private layout                       |

## Version 7 in practice

- **Layout.** Bytes 0–5 are `Date.now()` big-endian; byte 6 starts with nibble `7`; byte 8 starts with bits `10`; the rest is counter and random.
- **Ordering inside one millisecond.** RFC 9562 section 6.2 offers three methods. Method 1 (a counter seeded randomly each millisecond and stepped by one) is what Prisma's `uuid(7)` and the npm `uuid` package do: ids from one process sort in mint order. When the clock steps back, keep the last timestamp and step the counter; when the counter runs out, advance the timestamp by one millisecond. Across processes, order inside one millisecond is random.
- **Postgres.** Postgres 18 has `uuidv7()` (monotonic within one backend), `uuidv4()` and `uuid_extract_timestamp()` for versions 1 and 7. Postgres 17 has none of them for v7: `uuid_extract_timestamp()` returns null for a v7, so decode the first 12 hex digits yourself. A 17 database can carry a small SQL function named `public.uuidv7()` built from `gen_random_uuid()` with its first 48 bits replaced by the clock and the version nibble set; call it unqualified, and after the upgrade to 18 the built-in in `pg_catalog`, which is searched first, takes over. Pin the function's `search_path` like any other.

## Client-side or database-side generation

- **Client-side** (Prisma `@default(uuid(7))`): Prisma mints the id and the column has **no** database default. Works on every Postgres version and lets code know the id before the insert. Every insert that bypasses the client (raw SQL, `INSERT … SELECT`, a seed in SQL, a dashboard) must supply the id.
- **Database-side** (`@default(dbgenerated("uuidv7()"))`): the database mints it, so raw inserts are covered. Needs the function to exist before the first `CREATE TABLE` and in any shadow database, and on 17 every table then depends on a hand-made function.
- **Not both on one column.** A database default added by hand on top of `uuid(7)` is reported as drift by `prisma migrate diff`, which plans `DROP DEFAULT`.
- An explicit `id` in the create always wins, so code that must know the id first mints it with the same v7 helper the client uses.

## Secrets are not ids

A v7 id shows when it was made, and ids minted together are close together. RFC 9562 section 8: "Implementations SHOULD NOT assume that UUIDs are hard to guess." Anything that grants access or proves possession (an invitation link, a password-reset token, an API key, a nonce, an idempotency key) uses 122 random bits, `crypto.randomUUID()` or better a 256-bit token, in its own column if the row also needs an id. When a row id already doubles as a link token, splitting them is a schema change: add the token column, backfill it, switch readers, then let the id become v7.

Keep the rule enforced, not remembered: one helper for row ids, and a CI check that counts every random-v4 call and fails on any site not listed with its reason.

## Changing the id type later

- **`text` to `uuid`.** Only values that already parse as uuids can be cast (`USING id::uuid`); a cuid or a slug raises `22P02`. Either reseed, or build a mapping table and rewrite every foreign key, soft reference and id stored inside JSON.
- **Foreign keys block the retype.** Drop every foreign key on the columns, retype each table in one `ALTER TABLE` (one rewrite), then re-add the keys `NOT VALID` and `VALIDATE` them. Views that read the columns must be dropped and recreated.
- **Functions are late-bound.** A PL/pgSQL function with a `text` id parameter still compiles after the retype and fails at its first call. Change the signature and drop the old overload, because `CREATE OR REPLACE` with a new signature leaves it behind.
- **Raw SQL.** `= ANY(${ids}::text[])` and a minted `gen_random_uuid()::text` fail against `uuid` columns. With a driver that sends parameters untyped, as node-postgres and Prisma's `pg` adapter do, leave them uncast and the server types them from the column; a driver that sends typed parameters needs an explicit `::uuid` and assign minted values uncast: an `INSERT` stores a `uuid` value into a `text` column through the I/O assignment cast, so the same statement works before and after. Insert a minted id with no cast and let the column's type decide; `uuidv7()::text` fails against a `uuid` column.
- **Malformed input.** On a `text` column a junk id matches no row; on a `uuid` column the database refuses it, and the route answers 500 unless it validates the id at the boundary first. Substring search (`ILIKE`) does not exist for `uuid`; search ids by exact match only.
