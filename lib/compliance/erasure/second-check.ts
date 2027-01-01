/** When an erasure staff opened may start, and the second staff member's say: docs/compliance/08-requests-from-locked-out-people.md. */
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { canNameFacts, usableFactsOf } from "@/lib/backoffice/identity-check";
import { clearOpeningNoticeTx } from "@/lib/compliance/erasure/notices";
import {
  readOpeningWarnings,
  type OpeningWarning,
} from "@/lib/compliance/erasure/opening-warning";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { formatOperatorInstant } from "@/lib/time/operator-zone";

export const ERASURE_WAIT_MS = 7 * 24 * 3_600_000;
const AGREE_ACTION = "erasure.agree";

/** What the account's holder heard: `unsent` can be mailed again, `unreachable` can't. */
export type HolderMail = "sent" | "unsent" | "unreachable";

interface StaffOpened {
  id: string;
  userId: string | null;
  processAfter: Date | null;
  needsSecondCheck: boolean;
  secondCheckedAt: Date | null;
}

const mailOf = (warning: OpeningWarning | undefined): HolderMail => {
  if (warning?.state === "sent") return "sent";
  return warning?.state === "undelivered" && !warning.ourFault
    ? "unreachable"
    : "unsent";
};

/** As above, and whether the mail still waits for its turn. */
export async function holderMailOf(
  db: PrismaLike,
  requestId: string,
): Promise<{ mail: HolderMail; queued: boolean }> {
  const warning = (await readOpeningWarnings(db, [requestId])).get(requestId);
  return { mail: mailOf(warning), queued: warning?.state === "waiting" };
}

/** The 7 days count from the mail that left us; null while none has, because then nobody could object. */
function startsAtOf(
  { processAfter }: StaffOpened,
  warning: OpeningWarning | undefined,
): Date | null {
  const mail = mailOf(warning);
  if (mail === "unsent" || !processAfter) return null;
  if (warning?.state !== "sent") return processAfter;
  const fromMail = warning.sentAt.getTime() + ERASURE_WAIT_MS;
  return new Date(Math.max(fromMail, processAfter.getTime()));
}

/** Whether whoever agreed knew that the holder could not be told. */
async function agreedUnreachable(
  db: PrismaLike,
  requestId: string,
): Promise<boolean> {
  const row = await db.opsActionLog.findFirst({
    where: {
      targetKind: "ErasureRequest",
      targetId: requestId,
      action: AGREE_ACTION,
    },
    orderBy: { createdAt: "desc" },
    select: { after: true },
  });
  const after = row?.after;
  return (
    !!after &&
    typeof after === "object" &&
    !Array.isArray(after) &&
    after.holderUnreachable === true
  );
}

const accountActive = () =>
  new OpsRefusal(
    "ERASURE_ACCOUNT_ACTIVE",
    "The account now has bookings or payments its holder could name, so somebody still uses it. Refuse this request and check who is asking with two facts.",
  );

const needsAgreement = (message: string) =>
  new OpsRefusal("ERASURE_NEEDS_SECOND_CHECK", message);

/**
 * Refuses a pending request staff opened until its holder was told, the 7 days are over and, where
 * one is needed, a second staff member agreed. True when the claim must find that agreement.
 */
export async function assertStaffRequestMayStart(
  request: StaffOpened & { userId: string },
): Promise<boolean> {
  const { id, userId, needsSecondCheck, secondCheckedAt } = request;
  const warning = (await readOpeningWarnings(prisma, [id])).get(id);
  const startsAt = startsAtOf(request, warning);
  if (!startsAt) {
    throw new OpsRefusal(
      "ERASURE_NOT_WARNED",
      "Our email to the account's holder has not left us, so nobody could stop this request. Send it again; the 7 days start then.",
    );
  }
  if (startsAt > new Date()) {
    throw new OpsRefusal(
      "ERASURE_WAITING",
      `Support opened this request, so it can start only after ${formatOperatorInstant(startsAt)}. Until then the account's owner can still stop it.`,
    );
  }
  const unreachable = mailOf(warning) === "unreachable";
  if (!needsSecondCheck && !unreachable) return false;
  if (!secondCheckedAt) {
    throw needsAgreement(
      unreachable
        ? "Our email to the account's holder came back, so they could not object. A second staff member has to agree first, on the person's page."
        : "A second staff member has to agree first, on the person's page.",
    );
  }
  if (unreachable && !(await agreedUnreachable(prisma, id))) {
    await prisma.erasureRequest.updateMany({
      where: { id, status: "PENDING", secondCheckedAt },
      data: { secondCheckedAt: null, secondCheckedById: null },
    });
    throw needsAgreement(
      "Our email to the account's holder came back after a colleague agreed. A second staff member has to agree again, knowing that.",
    );
  }
  if (needsSecondCheck && (await holderCouldNameFacts(prisma, userId))) {
    throw accountActive();
  }
  return true;
}

async function holderCouldNameFacts(
  db: PrismaLike,
  userId: string,
): Promise<boolean> {
  const account = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true },
  });
  return !!account && canNameFacts(await usableFactsOf(db, account));
}

interface Decision {
  userId: string;
  requestId: string;
  actorId: string;
  agrees: boolean;
  /** What the screen told the second person, so they never agree without knowing it. */
  holderUnreachable: boolean;
  reason: string;
}

/** The second staff member agrees, or refuses and so ends the request. Never whoever opened it. */
export async function decideSecondCheckTx(
  tx: Tx,
  decision: Decision,
): Promise<void> {
  const { userId, requestId, actorId, agrees, reason } = decision;
  // The person's row first, as the erasure and the link that keeps the account take it.
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
  const request = await tx.erasureRequest.findFirst({
    where: {
      id: requestId,
      userId,
      processAfter: { not: null },
      openedByCleanUp: false,
    },
  });
  if (!request) throw new OpsRefusal("NOT_FOUND", "Request not found", 404);
  if (actorId === request.openedById || actorId === userId) {
    throw new OpsRefusal(
      "ERASURE_SECOND_PERSON_NEEDED",
      "You opened this request, so somebody else has to decide.",
      403,
    );
  }
  const warning = (await readOpeningWarnings(tx, [requestId])).get(requestId);
  const unreachable = mailOf(warning) === "unreachable";
  if (!request.needsSecondCheck && !unreachable) {
    throw new OpsRefusal(
      "ERASURE_NO_SECOND_CHECK",
      "This request needs no second person.",
    );
  }
  if (agrees) {
    if (unreachable !== decision.holderUnreachable) {
      throw new OpsRefusal(
        "ERASURE_CHANGED",
        "What happened to our email to the holder has changed. Load the page again and read it before you decide.",
      );
    }
    if (request.needsSecondCheck && (await holderCouldNameFacts(tx, userId))) {
      throw accountActive();
    }
  }
  const now = new Date();
  const { count } = await tx.erasureRequest.updateMany({
    where: {
      id: requestId,
      status: "PENDING",
      secondCheckedAt: null,
      OR: [{ openedById: null }, { openedById: { not: actorId } }],
    },
    data: {
      secondCheckedById: actorId,
      secondCheckedAt: now,
      ...(agrees
        ? {}
        : { status: "REJECTED", completedAt: now, notes: reason }),
    },
  });
  if (count === 0) {
    throw new OpsRefusal(
      "ERASURE_ALREADY_DECIDED",
      "Somebody has already decided this, or the request is no longer waiting.",
    );
  }
  if (!agrees) await clearOpeningNoticeTx(tx, requestId);
}

/** What a screen shows of a pending request staff opened. */
export interface StaffRequestShown {
  requestId: string;
  userId: string;
  openedAt: Date;
  /** Null when that colleague's account is gone. */
  openedBy: string | null;
  openedByYou: boolean;
  /** What the admin wrote when they opened it. */
  reason: string | null;
  /** Opened with a video call alone, because the account holds too few facts. */
  byCallAlone: boolean;
  mail: HolderMail;
  /** Null until the holder was told. */
  startsAt: Date | null;
  needsAgreement: boolean;
  agreedAt: Date | null;
}

/** Of these requests, the pending ones staff opened for somebody, by id. */
export async function staffRequestsShown(
  db: PrismaLike,
  ids: string[],
  viewerId: string,
): Promise<Map<string, StaffRequestShown>> {
  const requests = await db.erasureRequest.findMany({
    where: {
      id: { in: ids },
      status: "PENDING",
      processAfter: { not: null },
      openedByCleanUp: false,
    },
    include: { openedBy: { select: { name: true } } },
  });
  if (requests.length === 0) return new Map();
  const found = requests.map(({ id }) => id);
  const warnings = await readOpeningWarnings(db, found);
  const logs = await db.opsActionLog.findMany({
    where: {
      targetKind: "ErasureRequest",
      targetId: { in: found },
      action: "erasure.open",
    },
    select: { targetId: true, reason: true },
  });
  const reasons = new Map(logs.map((log) => [log.targetId, log.reason]));
  return new Map(
    requests.flatMap((request) => {
      if (!request.userId) return [];
      const warning = warnings.get(request.id);
      const mail = mailOf(warning);
      const shown: StaffRequestShown = {
        requestId: request.id,
        userId: request.userId,
        openedAt: request.requestedAt,
        openedBy: request.openedBy?.name ?? null,
        openedByYou: request.openedById === viewerId,
        reason: reasons.get(request.id) ?? null,
        byCallAlone: request.needsSecondCheck,
        mail,
        startsAt: startsAtOf(request, warning),
        needsAgreement: request.needsSecondCheck || mail === "unreachable",
        agreedAt: request.secondCheckedAt,
      };
      return [[request.id, shown] as const];
    }),
  );
}

/** The person's pending request that still waits for a second staff member; null when there is none. */
export async function erasureToAgreeOn(
  userId: string,
  viewerId: string,
): Promise<StaffRequestShown | null> {
  const requests = await prisma.erasureRequest.findMany({
    where: { userId, status: "PENDING" },
    select: { id: true },
  });
  const shown = await staffRequestsShown(
    prisma,
    requests.map(({ id }) => id),
    viewerId,
  );
  return (
    [...shown.values()].find(
      ({ needsAgreement, agreedAt }) => needsAgreement && !agreedAt,
    ) ?? null
  );
}
