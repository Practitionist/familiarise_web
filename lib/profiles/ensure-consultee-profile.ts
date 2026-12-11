/**
 * Lazy-create a `LearnerProfile` for the given user. Idempotent: safe to call
 * on every booking, invite-accept or onboarding step; an existing profile is
 * returned without a write. A STAFF or ADMIN account is refused before the
 * write (`refuseBackofficePersona`).
 *
 * Callers inside a `prisma.$transaction` pass `tx`, so the profile creation
 * commits or rolls back with the booking that needed it.
 *
 * A racing create is safe: the non-empty `update` makes Prisma compile one
 * `INSERT ... ON CONFLICT ("userId") DO UPDATE`, so the loser gets the same id
 * (an empty `update` compiles to a read then a plain INSERT that can raise P2002).
 */

import type { Prisma } from "@prisma/client";
import type { PrismaLike } from "@/lib/prisma";
import { refuseBackofficePersona } from "@/lib/profiles/backoffice-persona";

/** The create-or-join of a user's learner profile; its `update` must stay non-empty. */
export function learnerProfileUpsertArgs(userId: string) {
  return {
    where: { userId },
    create: { userId },
    update: { userId },
    select: { id: true },
  } satisfies Prisma.LearnerProfileUpsertArgs;
}

export async function ensureConsulteeProfile(
  db: PrismaLike,
  userId: string,
): Promise<string> {
  const existing = await db.learnerProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (existing) return existing.id;

  await refuseBackofficePersona(db, userId);
  const profile = await db.learnerProfile.upsert(
    learnerProfileUpsertArgs(userId),
  );
  return profile.id;
}
