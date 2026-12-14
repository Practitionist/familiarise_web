import type { PrismaLike } from "@/lib/prisma";
import { Refusal } from "@/lib/errors/refusal";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";

export const BACKOFFICE_HOLDS_NO_PERSONA = "BACKOFFICE_HOLDS_NO_PERSONA";

/**
 * STAFF and ADMIN accounts own no expert or learner profile. Every profile
 * creator calls this on its own transaction handle, before the profile write.
 */
export async function refuseBackofficePersona(
  db: PrismaLike,
  userId: string,
): Promise<void> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { role: true },
  });
  if (user && isBackofficeRole(user.role)) {
    throw new Refusal({
      code: BACKOFFICE_HOLDS_NO_PERSONA,
      httpStatus: 403,
      userMessage:
        "A back-office account can't hold an expert or learner profile. Use a personal account for this.",
      devMessage: `user ${userId} is ${user.role} and holds no persona`,
    });
  }
}
