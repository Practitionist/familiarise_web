/**
 * Lazy-create a `LearnerProfile` for the given user and link it via
 * `user.learnerProfileId`. Idempotent: safe to call on every booking /
 * invite-accept / onboarding step — if the profile already exists, this
 * returns the existing id without writing.
 *
 * Before this helper, the BetterAuth `user.create.after` hook force-
 * created a LearnerProfile for every signup (see lib/auth.ts). That
 * meant pure org-operators (PlatformRole.ORG_WORKSPACE) and consultants dragged
 * around a dangling consumer profile they never used. We now create on
 * first consumer action instead.
 *
 * The helper is transaction-aware — callers must pass `tx` when already
 * inside a `prisma.$transaction` so the profile creation participates in
 * the same atomic unit (booking + profile creation either both commit
 * or neither do).
 *
 * A racing create is safe: the non-empty `update` makes Prisma compile one
 * `INSERT ... ON CONFLICT ("userId") DO UPDATE`, so the loser gets the same id
 * (an empty `update` compiles to a read then a plain INSERT that can raise P2002).
 */

import type { Prisma } from "@prisma/client";
import type { PrismaLike } from "@/lib/prisma";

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
  // The common case, a linked profile, is one joined read and no write.
  const existing = await db.learnerProfile.findUnique({
    where: { userId },
    relationLoadStrategy: "join",
    select: { id: true, user: { select: { learnerProfileId: true } } },
  });
  if (existing && existing.user.learnerProfileId !== null) {
    return existing.id;
  }

  const profile = await db.learnerProfile.upsert(
    learnerProfileUpsertArgs(userId),
  );

  // Only write user.learnerProfileId if it's currently null/stale. We
  // cannot do a blind user.update because it would trigger a row-level
  // update on every call, inflating write traffic. A conditional update
  // via `where: { id, learnerProfileId: null }` avoids that for the
  // common case where the link was already set.
  await db.user.updateMany({
    where: { id: userId, learnerProfileId: null },
    data: { learnerProfileId: profile.id },
  });

  return profile.id;
}
