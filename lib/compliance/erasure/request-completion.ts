import type { ErasureStatus, ErasureVendor, Prisma } from "@prisma/client";
import type { Db, PrismaLike, Tx } from "@/lib/prisma";
import type { RunReport } from "@/lib/email/send-report";
import { OUTBOX_OWED } from "@/lib/outbox/status";
import { sendNotice, stageCompletionNoticeTx } from "./notices";

/** A request still open to processing; every other status is terminal. */
export const OPEN_ERASURE_STATUSES: ErasureStatus[] = [
  "PENDING",
  "IN_PROGRESS",
];

/** No Stream revocation or vendor erasure step is owed, dead-lettered ones included. */
const NOTHING_OWED = {
  streamRevocationRetries: { none: { status: { in: [...OUTBOX_OWED] } } },
  vendorErasureRetries: { none: { status: { in: [...OUTBOX_OWED] } } },
} satisfies Prisma.ErasureRequestWhereInput;

/** A request still open or owing a step: until it settles, the erasure owns the person's Stream user. */
export const UNSETTLED_ERASURE_WHERE = {
  OR: [{ status: { in: OPEN_ERASURE_STATUSES } }, { NOT: NOTHING_OWED }],
} satisfies Prisma.ErasureRequestWhereInput;

/**
 * A scrubbed request that owes nothing and was never completed, because its run stopped first. The
 * SENT STORAGE step tells it from a request under way whose scrub has not staged any step yet.
 */
export const SETTLED_ERASURE_WHERE = {
  ...NOTHING_OWED,
  status: "IN_PROGRESS",
  vendorErasureRetries: {
    ...NOTHING_OWED.vendorErasureRetries,
    some: { vendor: "STORAGE", status: "SENT" },
  },
} satisfies Prisma.ErasureRequestWhereInput;

/**
 * Completes an IN_PROGRESS request in one conditional write that also requires
 * every outbox step to be SENT, and stages the completion notice with it; returns
 * false while any step is still owed. The notice is sent after the commit; a
 * sweep passes its `report` so its notices reach Sentry once per run.
 */
export async function completeErasureRequestIfSettled(
  db: Db,
  erasureRequestId: string,
  now: Date,
  notes?: string,
  report?: RunReport,
): Promise<boolean> {
  const done = await db.$transaction(async (tx) => {
    const request = await tx.erasureRequest.findUnique({
      where: { id: erasureRequestId },
      select: { noticeEmail: true },
    });
    if (!request) return null;
    const { count } = await tx.erasureRequest.updateMany({
      where: {
        id: erasureRequestId,
        status: "IN_PROGRESS",
        noticeEmail: request.noticeEmail,
        ...NOTHING_OWED,
      },
      data: {
        status: "COMPLETED",
        completedAt: now,
        noticeEmail: null,
        ...(notes ? { notes } : {}),
      },
    });
    if (count === 0) return null;
    const notice = request.noticeEmail
      ? await stageCompletionNoticeTx(tx, erasureRequestId, request.noticeEmail)
      : null;
    return { notice };
  });
  if (!done) return false;
  await sendNotice(done.notice, report);
  return true;
}

/** Whether another request of theirs is open or owes a step, which needs the account row's id. */
export async function otherRequestOwes(
  db: PrismaLike,
  userId: string,
  erasureRequestId: string,
): Promise<boolean> {
  const unsettled = await db.erasureRequest.count({
    where: {
      userId,
      id: { not: erasureRequestId },
      ...UNSETTLED_ERASURE_WHERE,
    },
  });
  return unsettled > 0;
}

/** The request a scrub was asked to process was closed before the scrub could claim it. */
export class ErasureRequestClosedError extends Error {}

/**
 * Claims the person's open request for the scrub, or exactly `requestId`: marks it under way and
 * holds its row until the scrub commits, so whatever closes it lands first and is seen, or waits and misses.
 */
export async function claimOpenRequestTx(
  tx: Pick<Tx, "erasureRequest">,
  userId: string,
  requestId?: string,
): Promise<{ id: string } | null> {
  const [claimed] = await tx.erasureRequest.updateManyAndReturn({
    where: {
      userId,
      status: { in: OPEN_ERASURE_STATUSES },
      // Without an id the account holder deletes their own account, which nobody has to agree to.
      ...(requestId ? { id: requestId, ...AGREED_ERASURE_WHERE } : {}),
    },
    data: { status: "IN_PROGRESS" },
    select: { id: true },
  });
  if (!claimed && requestId) throw new ErasureRequestClosedError();
  return claimed ?? null;
}

/** Nobody has to agree first, or somebody has. Part of every write that starts an erasure staff opened. */
export const AGREED_ERASURE_WHERE = {
  OR: [{ needsSecondCheck: false }, { secondCheckedAt: { not: null } }],
} satisfies Prisma.ErasureRequestWhereInput;

/**
 * Puts a request back to PENDING after a run that scrubbed nothing; false when it must stay as it is.
 * The lock on the person's row makes a scrub under way commit first, so its claim is never undone.
 */
export async function returnUnscrubbedRequest(
  db: Db,
  { id, userId }: { id: string; userId: string },
  notes?: string,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    const { count } = await tx.erasureRequest.updateMany({
      where: { id, status: "IN_PROGRESS", user: { erasedAt: null } },
      data: { status: "PENDING", ...(notes ? { notes } : {}) },
    });
    return count > 0;
  });
}

/**
 * The request a self-service deletion is recorded on, under way from the start: the person's own
 * open one, else a new one. The scrub's write to the user row orders two callers, so they share it.
 */
export async function openSelfServiceRequestTx(
  tx: Pick<Tx, "erasureRequest">,
  userId: string,
  pseudonymousId: string,
): Promise<{ id: string }> {
  const claimed = await claimOpenRequestTx(tx, userId);
  if (claimed) return claimed;
  return tx.erasureRequest.create({
    data: {
      userId,
      status: "IN_PROGRESS",
      notes: `Deleted by the account holder (pseudonymousId=${pseudonymousId.slice(0, 12)}…)`,
    },
    select: { id: true },
  });
}

/**
 * Leaves the stored files of an account deleted in this transaction to the retry sweep, on a request
 * of its own: the request and its STORAGE step outlive the row, and the step names the files by its id.
 */
export async function stageRemovedAccountFilesTx(
  tx: Pick<Tx, "erasureRequest">,
  userId: string,
  notes: string,
): Promise<void> {
  await tx.erasureRequest.create({
    data: {
      status: "IN_PROGRESS",
      notes,
      vendorErasureRetries: {
        create: { vendor: "STORAGE", vendorRef: userId },
      },
    },
    select: { id: true },
  });
}

const OWED_LABEL: Record<ErasureVendor, string> = {
  STREAM: "your messages and call history",
  NOVU: "your notification profile",
  RAZORPAY: "your saved payment details",
  STORAGE: "your files and recordings",
  ACCOUNT: "the rest of your account record, unless the law makes us keep it",
};

/**
 * What the person deleting their own account is told, in plain words: COMPLETED only when no request
 * of theirs is open and no step is owed on any of them, a closed one included.
 */
export async function selfServiceErasureState(
  db: PrismaLike,
  userId: string,
): Promise<{ status: "IN_PROGRESS" | "COMPLETED"; pending: string[] }> {
  const requests = await db.erasureRequest.findMany({
    where: {
      userId,
      OR: [{ status: { in: OPEN_ERASURE_STATUSES } }, { NOT: NOTHING_OWED }],
    },
    select: OWED_STEPS_INCLUDE,
  });
  if (requests.length === 0) return { status: "COMPLETED", pending: [] };
  const labels = new Set(
    requests.flatMap((request) =>
      request.vendorErasureRetries.map((row) => OWED_LABEL[row.vendor]),
    ),
  );
  if (requests.some((request) => request.streamRevocationRetries.length > 0)) {
    labels.add(OWED_LABEL.STREAM);
  }
  return { status: "IN_PROGRESS", pending: [...labels] };
}

/** Puts the request's dead-lettered vendor steps back in the retry sweep's queue. */
export async function rearmDeadLetteredVendorErasure(
  db: PrismaLike,
  erasureRequestId: string,
): Promise<number> {
  const { count } = await db.vendorErasureOutbox.updateMany({
    where: { erasureRequestId, status: "DEAD_LETTER" },
    data: { status: "PENDING", attempts: 0, nextRetryAt: null },
  });
  return count;
}

const OWED_VENDOR_STEP = {
  vendor: true,
  status: true,
  lastError: true,
} satisfies Prisma.VendorErasureOutboxSelect;

const OWED_REVOCATION = {
  kind: true,
  status: true,
} satisfies Prisma.StreamRevocationOutboxSelect;

/** The request's owed steps as a list read includes them, for `describeOwedSteps`. */
export const OWED_STEPS_INCLUDE = {
  vendorErasureRetries: {
    where: { status: { in: [...OUTBOX_OWED] } },
    select: OWED_VENDOR_STEP,
    orderBy: { vendor: "asc" },
  },
  streamRevocationRetries: {
    where: { status: { in: [...OUTBOX_OWED] } },
    select: OWED_REVOCATION,
    orderBy: { createdAt: "asc" },
  },
} satisfies Prisma.ErasureRequestInclude;

/** One line per owed step; a waiting step also says what it is waiting for. */
export function describeOwedSteps(
  vendorSteps: Prisma.VendorErasureOutboxGetPayload<{
    select: typeof OWED_VENDOR_STEP;
  }>[],
  revocations: Prisma.StreamRevocationOutboxGetPayload<{
    select: typeof OWED_REVOCATION;
  }>[],
): string[] {
  return [
    ...vendorSteps.map((row) =>
      row.status === "PENDING" && row.lastError
        ? `${row.vendor} (${row.status}): ${row.lastError}`
        : `${row.vendor} (${row.status})`,
    ),
    ...revocations.map(
      (row) => `Stream revocation ${row.kind} (${row.status})`,
    ),
  ];
}

/** Every outbox step still owed, vendor erasure and Stream revocation alike, for the operator. */
export async function owedErasureSteps(
  db: PrismaLike,
  erasureRequestId: string,
  { exceptVendor }: { exceptVendor?: ErasureVendor } = {},
): Promise<string[]> {
  const owed = { erasureRequestId, status: { in: [...OUTBOX_OWED] } };
  const [vendorSteps, revocations] = await Promise.all([
    db.vendorErasureOutbox.findMany({
      where: exceptVendor ? { ...owed, vendor: { not: exceptVendor } } : owed,
      select: OWED_VENDOR_STEP,
      orderBy: { vendor: "asc" },
    }),
    db.streamRevocationOutbox.findMany({
      where: owed,
      select: OWED_REVOCATION,
      orderBy: { createdAt: "asc" },
    }),
  ]);
  return describeOwedSteps(vendorSteps, revocations);
}
