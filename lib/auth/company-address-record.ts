/** The staff log's rows about accounts moved off a company address: docs/authentication/leaving-a-company-address.md. */
import { Prisma } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";

export const ADDRESS_MOVE_ACTION = "user.move-company-address";

const moveRecordSelect = {
  id: true,
  createdAt: true,
  after: true,
} satisfies Prisma.OpsActionLogSelect;

type MoveRecord = {
  kind?: unknown;
  organizationId?: unknown;
  oldAddressHash?: unknown;
};
export const recordOf = (after: Prisma.JsonValue): MoveRecord =>
  after && typeof after === "object" && !Array.isArray(after) ? after : {};

export const movesOf = (db: Pick<Tx, "opsActionLog">, userId: string) =>
  db.opsActionLog.findMany({
    where: {
      targetKind: "User",
      targetId: userId,
      action: ADDRESS_MOVE_ACTION,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: moveRecordSelect,
  });

/** Each move of the account, newest first, for the person's page. */
export async function addressMovesOf(userId: string) {
  return (await movesOf(prisma, userId)).map(({ id, createdAt, after }) => ({
    id,
    at: createdAt,
    back: recordOf(after).kind === "back",
  }));
}

/** At erasure: the log rows stay, but nothing in them leads to the address any more. */
export async function forgetMovedAddressTx(
  tx: Pick<Tx, "$executeRaw">,
  userId: string,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE "OpsActionLog"
    SET "after" = jsonb_set("after", '{oldAddressHash}', 'null')
    WHERE "targetKind" = 'User' AND "targetId" = ${userId}
      AND "action" = ${ADDRESS_MOVE_ACTION}`;
}

/** What a log row shows its readers: the keyed hash only serves the way back. */
export function withoutOldAddress(after: Prisma.JsonValue): Prisma.JsonValue {
  if (!after || typeof after !== "object" || Array.isArray(after)) return after;
  const { oldAddressHash: _hash, ...shown } = after;
  return shown;
}

/** Rows the log's retention may take: a move's row stays until the account's erasure cleared its hash. */
export const MOVE_ROW_MAY_GO: Prisma.OpsActionLogWhereInput = {
  OR: [
    { action: { not: ADDRESS_MOVE_ACTION } },
    { after: { path: ["oldAddressHash"], equals: Prisma.AnyNull } },
  ],
};
