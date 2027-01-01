/** The staff log's rows about accounts moved off a company address: docs/authentication/leaving-a-company-address.md. */
import { Prisma } from "@prisma/client";
import { ownFactsOf } from "@/lib/backoffice/identity-check";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { emailDomain } from "@/lib/sso/domains";

export const ADDRESS_MOVE_ACTION = "user.move-company-address";
export const MOVE_OBJECTED_ACTION = "user.object-address-move";

/** When the account's holder last stopped a move; null when never. After that no move goes through. */
export const moveObjectedAt = async (
  db: Pick<Tx, "opsActionLog">,
  userId: string,
): Promise<Date | null> =>
  (
    await db.opsActionLog.findFirst({
      where: {
        targetKind: "User",
        targetId: userId,
        action: MOVE_OBJECTED_ACTION,
      },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    })
  )?.createdAt ?? null;

const moveRecordSelect = {
  id: true,
  createdAt: true,
  after: true,
} satisfies Prisma.OpsActionLogSelect;

/** The organisation that has proven the domain of `email`; null for a personal address. */
export const companyOf = (db: PrismaLike, email: string) =>
  db.orgDomainClaim.findFirst({
    where: { domain: emailDomain(email) ?? "", verifiedAt: { not: null } },
    select: { organizationId: true },
  });

/** Away from a company address, from there on to another personal one, or back to the company's. */
export type MoveKind = "away" | "onward" | "back";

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
    kind: recordOf(after).kind as MoveKind,
  }));
}

/** Whether only facts an organisation can't look up count: the account is on a company's address, or moved off one. */
export const needsOwnFacts = async (
  db: PrismaLike,
  account: { id: string; email: string },
) =>
  (await companyOf(db, account.email)) !== null ||
  (await movesOf(db, account.id)).length > 0;

/** What the person's page needs to check who is asking. */
export async function addressCheckOf(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });
  return {
    onCompanyAddress: user
      ? (await companyOf(prisma, user.email)) !== null
      : false,
    needsOwnFacts: user
      ? await needsOwnFacts(prisma, { id: userId, email: user.email })
      : false,
    ownFacts: await ownFactsOf(prisma, userId),
    moveObjectedAt: await moveObjectedAt(prisma, userId),
  };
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
  await tx.$executeRaw`
    UPDATE "OpsActionLog"
    SET "after" = jsonb_set("after", '{standing}', 'null')
    WHERE "targetKind" = 'User' AND "targetId" = ${userId}
      AND "action" = ${MOVE_OBJECTED_ACTION}`;
}

/** What a log row shows its readers: the keyed hash only serves the way back. */
export function withoutOldAddress(after: Prisma.JsonValue): Prisma.JsonValue {
  if (!after || typeof after !== "object" || Array.isArray(after)) return after;
  const { oldAddressHash: _hash, ...shown } = after;
  return shown;
}

/** Rows the log's retention may take: a move's and an objection's row stay until the account's erasure. */
export const MOVE_ROW_MAY_GO: Prisma.OpsActionLogWhereInput = {
  OR: [
    { action: { notIn: [ADDRESS_MOVE_ACTION, MOVE_OBJECTED_ACTION] } },
    {
      action: ADDRESS_MOVE_ACTION,
      after: { path: ["oldAddressHash"], equals: Prisma.AnyNull },
    },
    {
      action: MOVE_OBJECTED_ACTION,
      after: { path: ["standing"], equals: Prisma.AnyNull },
    },
  ],
};
