/** The wait before an account moves again after it left a company address: docs/authentication/leaving-a-company-address.md. */
import { randomBytes } from "node:crypto";
import { MOVE_OBJECTED_ACTION } from "@/lib/auth/company-address-record";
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
/** A request whose mail never leaves us is forgotten after this. */
const REQUEST_TTL_MS = 60 * DAY_MS;
/** Our own send takes this long at most; a second click within it must not mail twice. */
const SENDING_MS = 5 * 60_000;

// Every value starts with `<user id>:`, so an erasure and a completed move find the rows.
export const moveCodeIdentifier = (userId: string) =>
  storedVerificationIdentifier(`company-address-${userId}`);
const requestIdentifier = (userId: string) =>
  storedVerificationIdentifier(`company-address-wait-${userId}`);
const objectionIdentifier = (token: string) =>
  storedVerificationIdentifier(`company-address-object-${token}`);

type Holder = { id: string; email: string };
/** An objection link belongs to the address it was mailed to, and stops whichever move is open. */
const linkValue = ({ id, email }: Holder) =>
  `${id}:${storedVerificationIdentifier(`company-address-holder-${email}`)}`;

/**
 * Where a request stands. Its wait starts when the mail to the current address left us, because
 * only then can the holder object: `unsent` can be mailed again, `unreachable` can't.
 */
export type MoveWait =
  | { state: "waiting" | "ready"; readyAt: Date }
  | { state: "unsent"; queued: boolean }
  | { state: "unreachable" };

/** A move somebody asked for, by hashes of what allows it and of its address. */
export interface MoveRequest {
  id: string;
  basis: string;
  target: string;
  /** The new address, masked. */
  to: string;
  askedAt: Date;
  lapsesAt: Date;
  wait: MoveWait;
}

/** Our first send may still be under way. */
export const isSending = ({ askedAt, wait }: MoveRequest): boolean =>
  wait.state === "unsent" &&
  wait.queued &&
  Date.now() - askedAt.getTime() < SENDING_MS;

/** The account's request that has not lapsed; null when there is none. */
export async function moveRequestOf(
  db: PrismaLike,
  userId: string,
): Promise<MoveRequest | null> {
  const row = await db.verification.findFirst({
    where: {
      identifier: requestIdentifier(userId),
      expiresAt: { gt: new Date() },
    },
  });
  if (!row) return null;
  const [, basis, target, ...to] = row.value.split(":");
  const ref = moveNoticeRef(row.id);
  const mail = (await readMailStates(db, [ref], MOVE_ASKED_EMAIL)).get(ref);
  const wait = waitOf(mail);
  const lapsesAt =
    "readyAt" in wait
      ? new Date(wait.readyAt.getTime() + LAPSE_MS)
      : row.expiresAt;
  if (lapsesAt <= new Date()) return null;
  return {
    id: row.id,
    basis,
    target,
    to: to.join(":"),
    askedAt: row.createdAt,
    lapsesAt,
    wait,
  };
}

function waitOf(mail: OpeningWarning | undefined): MoveWait {
  if (mail?.state === "sent") {
    const readyAt = new Date(mail.sentAt.getTime() + MOVE_WAIT_MS);
    return { state: readyAt <= new Date() ? "ready" : "waiting", readyAt };
  }
  return mail?.state === "undelivered" && !mail.ourFault
    ? { state: "unreachable" }
    : { state: "unsent", queued: mail?.state === "waiting" };
}

/** Records the move, in place of an earlier request, and mails the account's current address. */
export async function askForMoveTx(
  tx: Tx,
  account: Holder,
  { to, basis, target }: { to: string; basis: string; target: string },
): Promise<{ readyAt: Date; notice: StagedNotice }> {
  await dropRequestTx(tx, account.id);
  const expiresAt = new Date(Date.now() + REQUEST_TTL_MS);
  const masked = maskAddress(to);
  const request = await tx.verification.create({
    data: {
      identifier: requestIdentifier(account.id),
      value: [account.id, basis, target, masked].join(":"),
      expiresAt,
    },
    select: { id: true },
  });
  const token = randomBytes(32).toString("base64url");
  await tx.verification.create({
    data: {
      identifier: objectionIdentifier(token),
      value: linkValue(account),
      expiresAt,
    },
  });
  const readyAt = new Date(Date.now() + MOVE_WAIT_MS);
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

/** Forgets the request and its mail's text. Links already mailed stay, to stop the next one. */
async function dropRequestTx(tx: Tx, userId: string): Promise<void> {
  const requests = await tx.verification.findMany({
    where: { identifier: requestIdentifier(userId) },
    select: { id: true },
  });
  for (const { id } of requests) {
    await tx.verification.deleteMany({ where: { id } });
    await clearMoveNoticeTx(tx, id);
  }
}

/** Forgets the request and every link to stop one, before the account leaves this address. */
export async function clearMoveRequestTx(
  tx: Tx,
  account: Holder,
): Promise<void> {
  await dropRequestTx(tx, account.id);
  await tx.verification.deleteMany({ where: { value: linkValue(account) } });
}

/**
 * Ends the account's open request with a link mailed to its current address, without a sign-in;
 * false when there is nothing to stop. Two people then claim the account, so the log row blocks
 * every further move.
 */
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
    const [userId] = link.value.split(":");
    // The person's row first, as the move takes it: one of the two sees what the other did.
    const [account] = await tx.$queryRaw<Holder[]>`
      SELECT "id", "email" FROM "User" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
    const { count } = await tx.verification.deleteMany({ where: live });
    if (count === 0 || !account || link.value !== linkValue(account)) {
      return false;
    }
    if (!(await moveRequestOf(tx, userId))) return false;
    await clearMoveRequestTx(tx, account);
    // A code already sent for it ends too.
    await tx.verification.deleteMany({
      where: { identifier: moveCodeIdentifier(userId) },
    });
    await recordOpsAction(tx, {
      actorUserId: null,
      actorRole: "SYSTEM",
      surface: "compliance.manage",
      action: MOVE_OBJECTED_ACTION,
      targetKind: "User",
      targetId: userId,
      reason: "Stopped with the link we mailed to the account's address",
      // Keeps the row until an erasure clears it: lib/auth/company-address-record.ts.
      after: { standing: true },
      correlationId: `user:${userId}`,
    });
    return true;
  });
}

/** What the person's page shows of the request; null when there is none. */
export async function moveRequestShown(
  userId: string,
): Promise<(MoveWait & { to: string; lapsesAt: Date }) | null> {
  const request = await moveRequestOf(prisma, userId);
  return (
    request && { ...request.wait, to: request.to, lapsesAt: request.lapsesAt }
  );
}
