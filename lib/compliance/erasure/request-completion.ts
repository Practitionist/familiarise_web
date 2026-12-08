import type { Prisma } from "@prisma/client";
import type { PrismaLike } from "@/lib/prisma";
import { OUTBOX_OWED } from "@/lib/outbox/status";

/** No Stream revocation or vendor erasure step is owed, dead-lettered ones included. */
const NOTHING_OWED = {
  streamRevocationRetries: { none: { status: { in: [...OUTBOX_OWED] } } },
  vendorErasureRetries: { none: { status: { in: [...OUTBOX_OWED] } } },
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

/** Every outbox step still owed, vendor erasure and Stream revocation alike, for the operator. */
export async function owedErasureSteps(
  db: PrismaLike,
  erasureRequestId: string,
): Promise<string[]> {
  const owed = { erasureRequestId, status: { in: [...OUTBOX_OWED] } };
  const [vendorSteps, revocations] = await Promise.all([
    db.vendorErasureOutbox.findMany({
      where: owed,
      select: { vendor: true, status: true },
      orderBy: { vendor: "asc" },
    }),
    db.streamRevocationOutbox.findMany({
      where: owed,
      select: { kind: true, status: true },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  return [
    ...vendorSteps.map((row) => `${row.vendor} (${row.status})`),
    ...revocations.map(
      (row) => `Stream revocation ${row.kind} (${row.status})`,
    ),
  ];
}
