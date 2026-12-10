/**
 * Lazily create the workspace profile for a user whose role is ORG_OPERATOR.
 * Idempotent on the `userId @unique`.
 *
 * Callers: `requireOnboarded`, which heals an onboarded ORG_OPERATOR row that
 * lacks the link. `POST /api/organizations` upserts the same row in its tx.
 */

import type { PrismaLike } from "@/lib/prisma";

export async function ensureOrgWorkspaceProfile(
  db: PrismaLike,
  userId: string,
): Promise<string> {
  const profile = await db.orgWorkspaceProfile.upsert({
    where: { userId },
    create: { userId },
    update: {},
    select: { id: true },
  });
  return profile.id;
}
