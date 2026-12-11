import type { ErasureVendor, Prisma } from "@prisma/client";
import type { PrismaLike, Tx } from "@/lib/prisma";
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

/**
 * The request a self-service deletion is recorded on, under way from the start: the person's own
 * open one, else a new one. The scrub's write to the user row orders two callers, so they share it.
 */
export async function openSelfServiceRequestTx(
  tx: Pick<Tx, "erasureRequest">,
  userId: string,
  pseudonymousId: string,
): Promise<{ id: string }> {
  const open = await tx.erasureRequest.findFirst({
    where: { userId, status: { in: ["PENDING", "IN_PROGRESS"] } },
    orderBy: { requestedAt: "desc" },
    select: { id: true },
  });
  if (!open) {
    return tx.erasureRequest.create({
      data: {
        userId,
        status: "IN_PROGRESS",
        notes: `Deleted by the account holder (pseudonymousId=${pseudonymousId.slice(0, 12)}…)`,
      },
      select: { id: true },
    });
  }
  await tx.erasureRequest.updateMany({
    where: { id: open.id, status: "PENDING" },
    data: { status: "IN_PROGRESS" },
  });
  return open;
}

const OWED_LABEL: Record<ErasureVendor, string> = {
  STREAM: "your messages and call history",
  NOVU: "your notification profile",
  RAZORPAY: "your saved payment details",
  STORAGE: "your files and recordings",
  ACCOUNT: "the rest of your account record, unless the law makes us keep it",
};

/** What the person deleting their own account is told: the request's status, and what is still being removed, in plain words. */
export async function selfServiceErasureState(
  db: PrismaLike,
  userId: string,
): Promise<{ status: "IN_PROGRESS" | "COMPLETED"; pending: string[] }> {
  const request = await db.erasureRequest.findFirst({
    where: { userId, status: { in: ["PENDING", "IN_PROGRESS"] } },
    orderBy: { requestedAt: "desc" },
    select: {
      vendorErasureRetries: OWED_STEPS_INCLUDE.vendorErasureRetries,
      streamRevocationRetries: OWED_STEPS_INCLUDE.streamRevocationRetries,
    },
  });
  if (!request) return { status: "COMPLETED", pending: [] };
  const labels = new Set(
    request.vendorErasureRetries.map((row) => OWED_LABEL[row.vendor]),
  );
  if (request.streamRevocationRetries.length > 0) {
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
