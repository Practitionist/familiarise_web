/**
 * An operator's hold and release of one earning, expert or organisation.
 *
 * Hold places an OPERATOR hold on a PENDING or READY row. Release clears the
 * operator and moderation holds (the ones an admin disposes of) and is refused
 * while the payment has an open refund or dispute; a dispute or overage hold
 * stays until its own settlement releases it, and the hold of a held top-up or
 * of a refund left to a person until that item is answered.
 */

import {
  EarningStatus,
  EarningsHoldReason,
  Prisma,
  RefundStatus,
} from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import {
  EarningsHoldRaceError,
  placeEarningsHolds,
  releaseEarningsHolds,
  type EarningsHoldDb,
  type EarningsSide,
} from "./earnings-holds";
import { OWED_ALREADY_HELD_PREFIX } from "@/lib/payments/operations/top-up-record";
import {
  CLASS_END_UNRECORDED_PREFIX,
  MISSED_SESSION_UNDECIDED_PREFIX,
  PARTIAL_CREDIT_PREFIX,
  SEAT_SHARE_UNRECORDED_PREFIX,
} from "@/lib/payments/operations/refund-purpose";

const HOLDABLE_FROM = new Set<EarningStatus>([
  EarningStatus.PENDING,
  EarningStatus.READY,
]);

/** The holds an operator release may clear. */
const OPERATOR_RELEASABLE: EarningsHoldReason[] = [
  EarningsHoldReason.OPERATOR,
  EarningsHoldReason.MODERATION,
];

/** OPERATOR holds keyed on an item of Refunds → Needs human: the item's answer ends them. */
const HELD_FOR_AN_ANSWER = [
  OWED_ALREADY_HELD_PREFIX,
  SEAT_SHARE_UNRECORDED_PREFIX,
  CLASS_END_UNRECORDED_PREFIX,
  MISSED_SESSION_UNDECIDED_PREFIX,
  PARTIAL_CREDIT_PREFIX,
] as const;

const OPEN_CLAIMS = {
  select: {
    refunds: {
      where: { status: RefundStatus.PENDING, deletedAt: null },
      select: { id: true },
    },
    disputes: {
      where: { status: { notIn: DISPUTE_INACTIVE_FOR_GATING } },
      select: { id: true },
    },
    childPayments: {
      where: {
        disputes: { some: { status: { notIn: DISPUTE_INACTIVE_FOR_GATING } } },
      },
      select: { id: true },
    },
  },
} satisfies Prisma.PaymentDefaultArgs;

function requireReason(reason: string) {
  if (reason.trim().length < 5) {
    throw new OpsRefusal(
      "REASON_REQUIRED",
      "Give a reason for this change.",
      400,
    );
  }
}

/** The earning and the table it lives in; expert ids are tried first. */
async function readEarning(db: EarningsHoldDb, id: string) {
  const select = { id: true, status: true, payment: OPEN_CLAIMS } as const;
  const expert = await db.expertEarnings.findUnique({
    where: { id },
    select,
  });
  const row =
    expert ??
    (await db.organizationEarnings.findUnique({ where: { id }, select }));
  if (!row) {
    throw new OpsRefusal("EARNING_NOT_FOUND", "Earning not found.", 404);
  }
  const side: EarningsSide = expert ? "expert" : "org";
  return {
    side,
    status: row.status,
    openClaims:
      row.payment.refunds.length +
      row.payment.disputes.length +
      row.payment.childPayments.length,
  };
}

const raced = () =>
  new OpsRefusal(
    "EARNING_CHANGED",
    "An earning changed while you were acting on it — reload and try again.",
  );

export async function holdEarnings(
  db: EarningsHoldDb,
  id: string,
  reason: string,
  opsActionId: string,
): Promise<{ side: EarningsSide; before: EarningStatus }> {
  requireReason(reason);
  const row = await readEarning(db, id);
  if (!HOLDABLE_FROM.has(row.status)) {
    throw new OpsRefusal(
      "EARNING_NOT_HOLDABLE",
      `Only pending or ready earnings can be held (this one is ${row.status}).`,
    );
  }
  try {
    const placed = await placeEarningsHolds(db, row.side, [id], {
      reason: EarningsHoldReason.OPERATOR,
      sourceRef: opsActionId,
      note: reason,
    });
    if (placed.length !== 1) throw raced();
  } catch (err) {
    if (err instanceof EarningsHoldRaceError) throw raced();
    throw err;
  }
  return { side: row.side, before: row.status };
}

export async function releaseHeldEarnings(
  db: EarningsHoldDb,
  id: string,
  reason: string,
  actorUserId: string,
  now = new Date(),
): Promise<{ side: EarningsSide; status: EarningStatus }> {
  requireReason(reason);
  const row = await readEarning(db, id);
  if (row.status !== EarningStatus.HELD) {
    throw new OpsRefusal(
      "EARNING_NOT_HELD",
      "Only held earnings can be released.",
    );
  }
  if (row.openClaims > 0) {
    throw new OpsRefusal(
      "EARNING_HAS_OPEN_CLAIM",
      "This payment has a refund or dispute still open — release once it settles.",
    );
  }
  const out = await releaseEarningsHolds(
    db,
    row.side,
    [id],
    {
      reasons: OPERATOR_RELEASABLE,
      exceptSourceRefPrefixes: HELD_FOR_AN_ANSWER,
    },
    { releasedById: actorUserId, now },
  );
  if (out.released.length === 0) {
    const [waiting] = await db.earningsHold.findMany({
      where: {
        ...(row.side === "expert"
          ? { expertEarningsId: id }
          : { organizationEarningsId: id }),
        reason: EarningsHoldReason.OPERATOR,
        OR: HELD_FOR_AN_ANSWER.map((prefix) => ({
          sourceRef: { startsWith: prefix },
        })),
        releasedAt: null,
      },
      orderBy: { placedAt: "asc" },
      select: { sourceRef: true },
      take: 1,
    });
    if (waiting && !waiting.sourceRef.startsWith(OWED_ALREADY_HELD_PREFIX)) {
      throw new OpsRefusal(
        "EARNING_HELD_FOR_SHARE",
        "A refund on this payment is left to a person and holds this earning; answer it in Refunds → Needs human and the hold ends.",
      );
    }
    if (waiting) {
      throw new OpsRefusal(
        "EARNING_HELD_FOR_TOP_UP",
        "A refund top-up on this payment holds this earning; release it from Refunds → Needs human once the top-up is paid.",
      );
    }
    throw new OpsRefusal(
      "EARNING_HELD_BY_SETTLEMENT",
      "A dispute or an unpaid overage charge holds this earning; it is released when that settles.",
    );
  }
  return { side: row.side, status: out.restored.get(id) ?? EarningStatus.HELD };
}
