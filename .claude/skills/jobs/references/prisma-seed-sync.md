# Keeping the seed suite in step with the schema

Keep `prisma/seed.ts` and `prisma/seedFiles/` compiling and producing realistic data. Focus on the models the user names, and still fix other compile breaks.

## Guardrails

- **The owner runs the seed.** Never run it, by any spelling (`npm run db:seed*`, `prisma db seed`, `tsx prisma/seed.ts`), and never reset or push a database. `DATABASE_URL` in `.env` is the shared `familiarise-dev`, not a throwaway.
- The seed refuses production and needs `SEED_TARGET_CONFIRM` naming the database (`prisma/seedFiles/seed-target.ts`). Do not weaken that guard.
- Sizes are `db:seed:small`, `medium` and `large` (`SEED_MODE`, `prisma/seedFiles/config.ts`); `db:seed:validation` runs cases that should be refused.
- Reuse the helpers in `prisma/seedFiles/utils.ts` and the quantities in `config.ts`. The suite already uses `@faker-js/faker`.
- Omit `id` on `Appointment`, `Consultation`, `Mentorship`, `Webinar` and `Class` rows, so Prisma generates a UUIDv7. A readable id such as `appt-1` is refused by the real routes (`eventIdSchema`). Unit-test mocks may use readable ids.
- A schema change follows [`prisma/AGENTS.md`](../../../../prisma/AGENTS.md).
- A new model gets a new numbered file; related entities share a number with a letter suffix. Keep the numbering contiguous (`AGENTS.md` section 4).

## Steps

1. Diff `prisma/schema.prisma` against the last commit where the seeds compiled. Run `npx prisma generate`.
2. The call order in `prisma/seed.ts` is the foreign-key order. Put a new module after everything it references.
3. One `export async function createXxx(deps)` per file: take parents as parameters, return created rows, log progress, scale with `SEED_MODE`.
4. Vary the data: experts and learners, weekly and custom schedules, every offering type, past and future bookings, every appointment status, several payment outcomes with a few refunds and disputes (ledgers stay balanced), organisations across statuses (enterprise data follows contracts, then programs, then assignments), and a few expired or archived rows.
5. Validate without a database:

   ```bash
   scripts/dev/heavy.sh --mem 8000 -- npx tsc --noEmit
   npx eslint prisma/seed.ts prisma/seedFiles/
   ```

   If Node aborts on memory, set `NODE_OPTIONS=--max-old-space-size=8192` on the typecheck; `heavy.sh` sets no heap. Usual causes: a stale client, a new required field, a changed enum value, or the wrong order.

6. Hand the owner the command (`npm run db:seed:small` first, which finds key violations fastest). Report what changed, the check results, and that the seed was not run. Leave committing to the user.
