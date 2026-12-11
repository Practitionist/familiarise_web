import type { Prisma } from "@prisma/client";
import type { PrismaLike } from "@/lib/prisma";
import { OUTBOX_OWED } from "@/lib/outbox/status";

/** No Stream revocation or vendor erasure step is owed, dead-lettered ones included. */
const NOTHING_OWED = {
  streamRevocationRetries: { none: { status: { in: [...OUTBOX_OWED] } } },
  vendorErasureRetries: { none: { status: { in: [...OUTBOX_OWED] } } },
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
 * every outbox step to be SENT; returns false while any step is still owed.
 */
export async function completeErasureRequestIfSettled(
  db: PrismaLike,
  erasureRequestId: string,
  now: Date,
  notes?: string,
): Promise<boolean> {
  const { count } = await db.erasureRequest.updateMany({
    where: { id: erasureRequestId, status: "IN_PROGRESS", ...NOTHING_OWED },
    data: {
      status: "COMPLETED",
      completedAt: now,
      ...(notes ? { notes } : {}),
    },
  });
  return count > 0;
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
): Promise<string[]> {
  const owed = { erasureRequestId, status: { in: [...OUTBOX_OWED] } };
  const [vendorSteps, revocations] = await Promise.all([
    db.vendorErasureOutbox.findMany({
      where: owed,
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
