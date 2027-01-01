/** The wait before an account moves again after it left a company address: docs/authentication/leaving-a-company-address.md. */
import { randomBytes } from "node:crypto";
import { storedVerificationIdentifier } from "@/lib/auth/verification-rows";
import {
  clearMoveNoticeTx,
  MOVE_ASKED_EMAIL,
  moveNoticeRef,
  stageMoveAskedNoticeTx,
  type StagedNotice,
} from "@/lib/compliance/erasure/notices";
import {
  readMailStates,
  type OpeningWarning,
} from "@/lib/compliance/erasure/opening-warning";
import { maskAddress } from "@/lib/enterprise/mask-address";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { getAppUrl } from "@/lib/url";

const DAY_MS = 24 * 3_600_000;
export const MOVE_WAIT_MS = 7 * DAY_MS;
/** How long after the wait the move can still be made; then it has to be asked for again. */
const LAPSE_MS = 14 * DAY_MS;

// Every value starts with `<user id>:`, so an erasure and a completed move find the rows.
export const moveCodeIdentifier = (userId: string) =>
  storedVerificationIdentifier(`company-address-${userId}`);
export const moveRequestIdentifier = (userId: string) =>
  storedVerificationIdentifier(`company-address-wait-${userId}`);
const objectionIdentifier = (token: string) =>
  storedVerificationIdentifier(`company-address-object-${token}`);

/** A move somebody asked for. `binding` covers the account, the address and what allows the move. */
export interface MoveRequest {
  id: string;
  objected: boolean;
  readyAt: Date;
  lapsesAt: Date;
  binding: string;
  /** The new address, masked. */
  to: string;
}

const OPEN = "open";
const OBJECTED = "objected";

/** The account's request that has not lapsed; null when there is none. */
export async function moveRequestOf(
  db: PrismaLike,
  userId: string,
): Promise<MoveRequest | null> {
  const row = await db.verification.findFirst({
    where: {
      identifier: moveRequestIdentifier(userId),
      expiresAt: { gt: new Date() },
    },
  });
  if (!row) return null;
  const [, state, readyAt, binding, ...to] = row.value.split(":");
  return {
    id: row.id,
    objected: state !== OPEN,
    readyAt: new Date(Number(readyAt)),
    lapsesAt: row.expiresAt,
    binding,
    to: to.join(":"),
  };
}

/** Records the move, in place of an earlier request, and tells the account's current address. */
export async function askForMoveTx(
  tx: Tx,
  account: { id: string; email: string },
  { to, binding }: { to: string; binding: string },
): Promise<{ readyAt: Date; notice: StagedNotice }> {
  await clearMoveRequestTx(tx, account.id);
  const readyAt = new Date(Date.now() + MOVE_WAIT_MS);
  const expiresAt = new Date(readyAt.getTime() + LAPSE_MS);
  const masked = maskAddress(to);
  const request = await tx.verification.create({
    data: {
      identifier: moveRequestIdentifier(account.id),
      value: [account.id, OPEN, readyAt.getTime(), binding, masked].join(":"),
      expiresAt,
    },
    select: { id: true },
  });
  const token = randomBytes(32).toString("base64url");
  await tx.verification.create({
    data: {
      identifier: objectionIdentifier(token),
      value: `${account.id}:${request.id}`,
      expiresAt,
    },
  });
  const notice = await stageMoveAskedNoticeTx(
    tx,
    { id: request.id, userId: account.id, email: account.email },
    {
      to: masked,
      readyAt,
      // In the fragment, which no server or proxy on the way ever sees or logs.
      objectUrl: `${getAppUrl()}/auth/keep-address#token=${token}`,
    },
  );
  return { readyAt, notice };
}

/** Forgets the account's request, its link and its mail's text, whatever became of it. */
export async function clearMoveRequestTx(
  tx: Tx,
  userId: string,
): Promise<void> {
  const identifier = moveRequestIdentifier(userId);
  const requests = await tx.verification.findMany({
    where: { identifier },
    select: { id: true },
  });
  for (const { id } of requests) {
    await tx.verification.deleteMany({
      where: { OR: [{ id }, { value: `${userId}:${id}` }] },
    });
    await clearMoveNoticeTx(tx, id);
  }
}

/** Ends the request the mailed link belongs to, without a sign-in; false when it can no longer be stopped. */
export async function objectToMove(token: string): Promise<boolean> {
  // Loaded on use: the ops log reaches the route helpers and with them the auth config.
  const { recordOpsAction } = await import("@/lib/backoffice/ops-action-log");
  return prisma.$transaction(async (tx) => {
    const live = {
      identifier: objectionIdentifier(token),
      expiresAt: { gt: new Date() },
    };
    const link = await tx.verification.findFirst({ where: live });
    if (!link) return false;
    const [userId, requestId] = link.value.split(":");
    // The person's row first, as the move takes it: one of the two sees what the other did.
    await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
    const { count } = await tx.verification.deleteMany({ where: live });
    const request = await moveRequestOf(tx, userId);
    if (count === 0 || request?.id !== requestId || request.objected) {
      return false;
    }
    const { readyAt, binding, to } = request;
    await tx.verification.update({
      where: { id: requestId },
      data: {
        value: [userId, OBJECTED, readyAt.getTime(), binding, to].join(":"),
      },
    });
    // A code already sent for it ends too.
    await tx.verification.deleteMany({
      where: { identifier: moveCodeIdentifier(userId) },
    });
    await clearMoveNoticeTx(tx, requestId);
    await recordOpsAction(tx, {
      actorUserId: null,
      actorRole: "SYSTEM",
      surface: "compliance.manage",
      action: "user.object-address-move",
      targetKind: "User",
      targetId: userId,
      reason: "Stopped with the link we mailed to the account's address",
      correlationId: `user:${userId}`,
    });
    return true;
  });
}

/** What the person's page shows of the request; null when there is none. */
export async function moveRequestShown(userId: string): Promise<{
  state: "waiting" | "ready" | "objected";
  to: string;
  readyAt: Date;
  lapsesAt: Date;
  mail: OpeningWarning["state"];
} | null> {
  const request = await moveRequestOf(prisma, userId);
  if (!request) return null;
  const { id, objected, to, readyAt, lapsesAt } = request;
  const ref = moveNoticeRef(id);
  const mail = (await readMailStates(prisma, [ref], MOVE_ASKED_EMAIL)).get(ref);
  let state: "waiting" | "ready" | "objected" = "waiting";
  if (objected) state = "objected";
  else if (readyAt <= new Date()) state = "ready";
  return { state, to, readyAt, lapsesAt, mail: mail?.state ?? "unrecorded" };
}
