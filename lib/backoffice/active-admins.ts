import type { Tx } from "@/lib/prisma";

/** Non-banned ADMIN users; read only by the payout maker-checker, the fee-schedule self-approval wait and two display choices. */
export function countActiveAdmins(db: Pick<Tx, "user">): Promise<number> {
  return db.user.count({ where: { role: "ADMIN", banned: false } });
}
