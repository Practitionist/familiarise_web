/** Accounts that never finished onboarding and that nobody signs in to: docs/compliance/07-contacts-invitations-and-sign-in-data.md. */
import type { Prisma } from "@prisma/client";
import {
  DORMANT_ACCOUNT_MONTHS,
  DORMANT_NOTICE_DAYS,
} from "@/lib/auth/unfinished-account";
import {
  clearOpeningNoticeTx,
  sendNotice,
  stageDormantNoticeTx,
  type StagedNotice,
} from "@/lib/compliance/erasure/notices";
import {
  completeErasureRequestIfSettled,
  ErasureRequestClosedError,
  OPEN_ERASURE_STATUSES,
  returnUnscrubbedRequest,
} from "@/lib/compliance/erasure/request-completion";
import {
  ErasureBlockedByBookingsError,
  ErasureBlockedBySoleOwnerError,
  ErasureNoLongerAppliesError,
  hasMoneyInFlight,
  moneyInFlightForUser,
  scrubUser,
} from "@/lib/compliance/erasure/scrub-user";
import {
  readOpeningWarnings,
  type OpeningWarning,
} from "@/lib/compliance/erasure/opening-warning";
import {
  createKeepLinkTx,
  moveErasureWaitTx,
} from "@/lib/compliance/locked-out-rights";
import type { RunReport } from "@/lib/email/send-report";
import prisma, { type Tx } from "@/lib/prisma";

const DAY_MS = 24 * 3_600_000;
const BLOCKED_RETRY_DAYS = 7;
const FOLLOWED_PER_RUN = 200;

const daysAfter = (now: Date, days: number) =>
  new Date(now.getTime() + days * DAY_MS);

function dormantSince(now: Date): Date {
  const since = new Date(now);
  since.setUTCMonth(since.getUTCMonth() - DORMANT_ACCOUNT_MONTHS);
  return since;
}

/**
 * Verified, never finished onboarding and no sign-in for 12 months. A payment, support case, report or
 * privacy complaint, open or closed, keeps the account for good. `ownRequestId` is the request being carried out.
 */
export function dormantAccountWhere(
  now: Date,
  ownRequestId?: string,
): Prisma.UserWhereInput {
  const since = dormantSince(now);
  return {
    role: "USER",
    erasedAt: null,
    emailVerified: true,
    onboardingCompleted: false,
    sessions: { none: {} },
    payments: { none: {} },
    consumerInvoices: { none: {} },
    supportCasesRequested: { none: {} },
    supportCasesSubmitted: { none: {} },
    reportsSubmitted: { none: {} },
    reportsReceived: { none: {} },
    digitalProductReports: { none: {} },
    dpdpGrievances: { none: {} },
    orgMemberships: { none: { role: "OWNER", status: "ACTIVE" } },
    erasureRequests: {
      none: {
        ...(ownRequestId ? { id: { not: ownRequestId } } : {}),
        OR: [
          { status: { in: OPEN_ERASURE_STATUSES } },
          // They want to keep it, an admin refused it, or no warning reached them.
          {
            status: { in: ["WITHDRAWN", "REJECTED"] },
            completedAt: { gte: since },
          },
        ],
      },
    },
    banned: false,
    OR: [
      { lastSignInAt: { lt: since } },
      { lastSignInAt: null, createdAt: { lt: since } },
    ],
  };
}

/** The rule on a locked account: everything `dormantAccountWhere` asks, and no invitation waiting for its address. */
async function stillDormant(
  tx: Tx,
  id: string,
  now: Date,
  ownRequestId?: string,
): Promise<{ email: string } | null> {
  const user = await tx.user.findFirst({
    where: { ...dormantAccountWhere(now, ownRequestId), id },
    select: { email: true },
  });
  if (!user) return null;
  const invited = await tx.invitation.findFirst({
    where: {
      email: { equals: user.email, mode: "insensitive" },
      status: "PENDING",
      expiresAt: { gt: now },
    },
    select: { id: true },
  });
  return invited ? null : user;
}

async function announce(id: string, now: Date): Promise<StagedNotice | null> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id}::uuid FOR UPDATE`;
    const user = await stillDormant(tx, id, now);
    if (!user) return null;
    const processAfter = daysAfter(now, DORMANT_NOTICE_DAYS);
    const request = await tx.erasureRequest.create({
      data: {
        userId: id,
        openedByCleanUp: true,
        processAfter,
        reason: `No sign-in for ${DORMANT_ACCOUNT_MONTHS} months, and never finished setting up`,
      },
      select: { id: true },
    });
    const keepUrl = await createKeepLinkTx(tx, {
      userId: id,
      requestId: request.id,
      expiresAt: processAfter,
    });
    return stageDormantNoticeTx(
      tx,
      { id: request.id, userId: id, email: user.email },
      { processAfter, keepUrl },
    );
  });
}

/** Mails each dormant account its 14 days; `invited` are accounts an invitation waits for. */
export async function announceDormantAccounts(
  now: Date,
  opts: { limit: number; invited: string[]; report: RunReport },
): Promise<{ announced: number; failures: string[] }> {
  const candidates = await prisma.user.findMany({
    where: { ...dormantAccountWhere(now), id: { notIn: opts.invited } },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: opts.limit,
  });
  let announced = 0;
  const failures: string[] = [];
  for (const { id } of candidates) {
    try {
      const notice = await announce(id, now);
      if (!notice) continue;
      announced += 1;
      await sendNotice(notice, opts.report);
    } catch {
      failures.push(id);
    }
  }
  return { announced, failures };
}

/** Puts a request that could not be carried out back for an admin to see, and for a later run. */
async function postpone(
  request: { id: string; userId: string },
  now: Date,
  notes: string,
): Promise<void> {
  await returnUnscrubbedRequest(prisma, request, notes);
  await prisma.erasureRequest.updateMany({
    where: { id: request.id, status: "PENDING" },
    data: { notes, processAfter: daysAfter(now, BLOCKED_RETRY_DAYS) },
  });
}

/** Closes a request without an erasure and keeps the reason for an admin. The account is left alone for 12 months. */
async function drop(
  requestId: string,
  now: Date,
  notes: string,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.erasureRequest.updateMany({
      where: { id: requestId, status: { in: OPEN_ERASURE_STATUSES } },
      data: {
        status: "WITHDRAWN",
        completedAt: now,
        notes,
      },
    });
    if (count > 0) await clearOpeningNoticeTx(tx, requestId);
  });
}

const warningEnds = (warning: OpeningWarning, now: Date): Date =>
  daysAfter(
    warning.state === "sent" ? warning.sentAt : now,
    DORMANT_NOTICE_DAYS,
  );

/** Starts the 14 days when the mail was really sent, and closes a request whose mail reached nobody. */
async function followWarnings(now: Date): Promise<void> {
  const requests = await prisma.erasureRequest.findMany({
    where: { status: "PENDING", openedByCleanUp: true, userId: { not: null } },
    orderBy: [{ processAfter: "asc" }, { id: "asc" }],
    take: FOLLOWED_PER_RUN,
    select: { id: true, userId: true, processAfter: true },
  });
  const warnings = await readOpeningWarnings(
    prisma,
    requests.map(({ id }) => id),
  );
  for (const { id, userId, processAfter } of requests) {
    const warning = warnings.get(id);
    if (!warning || !userId || !processAfter) continue;
    if (warning.state === "undelivered" || warning.state === "unrecorded") {
      const why =
        warning.state === "undelivered"
          ? warning.why
          : "we have no record that it was sent";
      await drop(id, now, `Not erased: the warning reached nobody, ${why}`);
      continue;
    }
    // Never earlier: a request put off for another reason keeps its later date.
    const ends = warningEnds(warning, now);
    if (ends > processAfter) {
      await prisma.$transaction((tx) =>
        moveErasureWaitTx(tx, { id, userId }, ends),
      );
    }
  }
}

/** Judged again in the erasure's transaction: a bounce may have arrived since. */
async function warnedInTime(
  tx: Tx,
  requestId: string,
  now: Date,
): Promise<boolean> {
  const warning = (await readOpeningWarnings(tx, [requestId])).get(requestId);
  return warning?.state === "sent" && warningEnds(warning, now) <= now;
}

/**
 * Carries out the oldest request whose 14 days are over, at most one a run. The rule is judged again
 * on the locked account in the erasure's own transaction, so nothing that spares it can slip in between.
 */
export async function eraseDueDormantAccount(
  now: Date,
): Promise<{ erased: number; failure: string | null }> {
  await followWarnings(now);
  const due = await prisma.erasureRequest.findFirst({
    where: {
      status: "PENDING",
      openedByCleanUp: true,
      processAfter: { lte: now },
      userId: { not: null },
    },
    orderBy: [{ processAfter: "asc" }, { id: "asc" }],
    select: { id: true, userId: true },
  });
  if (!due?.userId) return { erased: 0, failure: null };
  const request = { id: due.id, userId: due.userId };
  try {
    if (hasMoneyInFlight(await moneyInFlightForUser(prisma, request.userId))) {
      await postpone(request, now, "Not erased: money is still moving");
      return { erased: 0, failure: null };
    }
    const result = await scrubUser(prisma, request.userId, {
      requestId: request.id,
      onlyIf: async (tx) =>
        (await warnedInTime(tx, request.id, now)) &&
        (await stillDormant(tx, request.userId, now, request.id)) !== null,
    });
    // A step a vendor still owes leaves the request to the retry sweep.
    if (result.vendorFailures.length === 0) {
      await completeErasureRequestIfSettled(prisma, request.id, now);
    }
    return { erased: 1, failure: null };
  } catch (error) {
    if (error instanceof ErasureNoLongerAppliesError) {
      await drop(
        request.id,
        now,
        "Not erased: the account is in use, has something that must stay, or its warning bounced",
      );
      return { erased: 0, failure: null };
    }
    if (error instanceof ErasureRequestClosedError) {
      return { erased: 0, failure: null };
    }
    if (
      error instanceof ErasureBlockedByBookingsError ||
      error instanceof ErasureBlockedBySoleOwnerError
    ) {
      await postpone(request, now, `Not erased: ${error.message}`);
      return { erased: 0, failure: null };
    }
    await postpone(request, now, "Not erased: the run failed");
    return { erased: 0, failure: request.userId };
  }
}
