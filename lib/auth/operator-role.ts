import type { EndedSessions } from "@/lib/auth/session-access-log";
import { revokeAllUserSessions } from "@/lib/auth/session-revoke";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import type { Tx } from "@/lib/prisma";

/** The roles an operator account can hold. */
export const BACKOFFICE_ROLES = ["STAFF", "ADMIN"] as const;
export type BackofficeRole = (typeof BACKOFFICE_ROLES)[number];

/** Locks every admin who can sign in, by id so that two callers never deadlock, and returns their ids. */
async function lockAdmins(tx: Pick<Tx, "$queryRaw">): Promise<string[]> {
  const admins = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "User"
    WHERE "role" = 'ADMIN' AND "banned" IS NOT TRUE AND "erasedAt" IS NULL
    ORDER BY "id" FOR NO KEY UPDATE`;
  return admins.map((admin) => admin.id);
}

/** The account that would leave is the only admin who can sign in. */
export class LastAdminError extends Error {
  constructor() {
    super("The only admin who can sign in can't leave");
    this.name = "LastAdminError";
  }
}

/**
 * Refuses to let the only admin who can sign in go. It takes the lock an acting admin takes, so admins leaving, or
 * acting on each other, at the same moment take turns. Run it first in the transaction that erases an admin.
 */
export async function assertAnotherAdminStays(
  tx: Pick<Tx, "$queryRaw">,
  leavingUserId: string,
): Promise<void> {
  const admins = await lockAdmins(tx);
  if (!admins.some((id) => id !== leavingUserId)) {
    throw new LastAdminError();
  }
}

/**
 * Locks every admin who can sign in and refuses an actor who is no longer one, so admins acting on each other take
 * turns. The actor stays an admin and never acts on themselves, so one always remains.
 */
export async function lockActingAdmin(
  tx: Pick<Tx, "$queryRaw">,
  actorUserId: string,
): Promise<void> {
  if (!(await lockAdmins(tx)).includes(actorUserId)) {
    throw new OpsRefusal(
      "NO_LONGER_ADMIN",
      "You are no longer an admin, so nothing was changed.",
      403,
    );
  }
}

/**
 * Moves an operator between STAFF and ADMIN and ends every session they have. The role is read from the row on every
 * request, so what the old one allowed stops with the commit; the caller stamps the ended sessions after it.
 */
export async function changeOperatorRole(
  tx: Tx,
  operator: { id: string; role: BackofficeRole },
  to: BackofficeRole,
): Promise<{ revoked: number; ended: EndedSessions[] }> {
  if (operator.role === to) {
    throw new OpsRefusal(
      "ROLE_UNCHANGED",
      `They already are ${to === "ADMIN" ? "an admin" : "staff"}.`,
      409,
    );
  }
  const moved = await tx.user.updateMany({
    where: { id: operator.id, role: operator.role },
    data: { role: to },
  });
  if (moved.count === 0) {
    throw new OpsRefusal(
      "ROLE_CHANGED",
      "Someone changed their role a moment ago. Look at the page again.",
      409,
    );
  }
  const profile = {
    where: { userId: operator.id },
    create: { userId: operator.id },
    update: {},
  };
  await (to === "ADMIN"
    ? tx.adminProfile.upsert(profile)
    : tx.staffProfile.upsert(profile));
  return revokeAllUserSessions(tx, operator.id);
}
