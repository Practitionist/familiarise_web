import type { EarningStatus } from "@prisma/client";
import type { z } from "zod";

import { readExpertCollaborations } from "@/lib/backoffice/collaborations-read";
import {
  USER_360_ROWS,
  type user360ExpertSchema,
} from "@/lib/backoffice/user-360-schemas";
import { readOwnStrikes } from "@/lib/booking/expert-reliability";
import { EXPERT_STRIKE_THRESHOLD } from "@/lib/booking/expert-reliability-rules";
import { reportSentryError } from "@/lib/observability/report";
import { panReviewVersion } from "@/lib/payments/payouts/review-versions";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import {
  personNamesMatch,
  verifiedPayoutHolderName,
} from "@/lib/payments/tax/pan-verification";
import prisma from "@/lib/prisma";

/** User 360's Expert tab: an expert's money and standing, read when the tab is opened. */

const TAKE = USER_360_ROWS;
const EXPERT_PAYOUTS_TAKE = 5;
const newestFirst = [{ createdAt: "desc" as const }, { id: "asc" as const }];

/** The PAN state the 194-O rate reads, the name stated on the PAN with the record's review stamp, and the names the Verify PAN door compares. */
async function readPanState(expertProfileId: string, name: string) {
  const taxInfo = await prisma.expertTaxInfo.findUnique({
    where: { expertProfileId },
    select: {
      panEncrypted: true,
      panLast4: true,
      panHolderName: true,
      isPanVerified: true,
    },
  });
  const payoutHolderName = await verifiedPayoutHolderName(
    prisma,
    expertProfileId,
  );
  let state: "VERIFIED" | "PENDING" | "NOT_PROVIDED" = "NOT_PROVIDED";
  if (taxInfo?.panEncrypted)
    state = taxInfo.isPanVerified ? "VERIFIED" : "PENDING";
  return {
    state,
    panLast4: taxInfo?.panLast4 ?? null,
    panHolderName: taxInfo?.panHolderName ?? null,
    reviewVersion: taxInfo ? panReviewVersion(taxInfo) : null,
    payoutHolderName,
    namesMatch: personNamesMatch(name, payoutHolderName),
  };
}

/** Earned and not yet paid out: in its hold, held, ready, or rolled into a payout that has not left. */
const UNPAID_EARNING_STATUSES: ReadonlySet<EarningStatus> = new Set([
  "PENDING",
  "PENDING_TRUST",
  "HELD",
  "READY",
  "BATCHED",
]);

/** The expert's share by status, in one grouped read. */
async function readEarnings(expertProfileId: string) {
  const groups = await prisma.expertEarnings.groupBy({
    by: ["status"],
    where: { expertProfileId },
    _sum: { expertSharePaise: true },
  });
  let pendingPaise = 0;
  let paidPaise = 0;
  for (const group of groups) {
    const paise = Number(group._sum.expertSharePaise ?? 0);
    if (group.status === "PAID") paidPaise += paise;
    else if (UNPAID_EARNING_STATUSES.has(group.status)) pendingPaise += paise;
  }
  return { pendingPaise, paidPaise };
}

async function readPayouts(expertProfileId: string) {
  const rows = await prisma.expertPayout.findMany({
    where: { expertProfileId },
    orderBy: newestFirst,
    take: EXPERT_PAYOUTS_TAKE,
    select: {
      id: true,
      amountPaise: true,
      status: true,
      createdAt: true,
      processedAt: true,
    },
  });
  return rows.map((row) => ({
    id: row.id,
    amountPaise: Number(row.amountPaise),
    currency: SETTLEMENT_CURRENCY,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    processedAt: row.processedAt?.toISOString() ?? null,
  }));
}

async function readVerifications(expertProfileId: string) {
  const rows = await prisma.expertProfileVerification.findMany({
    relationLoadStrategy: "join",
    where: { expertProfileId },
    orderBy: [{ submittedAt: "desc" }, { id: "asc" }],
    take: TAKE,
    select: {
      id: true,
      status: true,
      submittedAt: true,
      reviewedAt: true,
      _count: { select: { documents: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    submittedAt: row.submittedAt.toISOString(),
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    documents: row._count.documents,
  }));
}

async function readStrikes(expertProfileId: string) {
  const strikes = await readOwnStrikes(expertProfileId);
  return { ...strikes, reviewAt: EXPERT_STRIKE_THRESHOLD };
}

async function readCollaborations(expertProfileId: string) {
  const rows = await readExpertCollaborations(expertProfileId);
  return rows.map((row) => ({
    ...row,
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
  }));
}

/**
 * The Expert tab; null for an account with no expert profile. Its parts are
 * read one after another, and one that fails reads as null on its own, with
 * the failures reported once.
 */
export async function readUser360Expert(
  userId: string,
): Promise<z.input<typeof user360ExpertSchema> | null> {
  const owner = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true, expertProfile: { select: { id: true } } },
  });
  const expertProfileId = owner?.expertProfile?.id;
  if (!owner || !expertProfileId) return null;

  const failed: string[] = [];
  let firstError: unknown;
  const part = async <T>(name: string, read: () => Promise<T>) => {
    try {
      return await read();
    } catch (error) {
      if (failed.length === 0) firstError = error;
      failed.push(name);
      return null;
    }
  };

  const earnings = await part("earnings", () => readEarnings(expertProfileId));
  const payouts = await part("payouts", () => readPayouts(expertProfileId));
  const verifications = await part("verifications", () =>
    readVerifications(expertProfileId),
  );
  const pan = await part("pan", () =>
    readPanState(expertProfileId, owner.name),
  );
  const frozen = await part("payout account", () =>
    prisma.payoutAccount.count({
      where: { expertProfileId, payoutsFrozenAt: { not: null } },
    }),
  );
  const strikes = await part("strikes", () => readStrikes(expertProfileId));
  const collaborations = await part("collaborations", () =>
    readCollaborations(expertProfileId),
  );

  if (failed.length > 0) {
    reportSentryError(firstError, {
      subsystem: "admin",
      op: "user-360.expert",
      extra: { userId, failed },
    });
  }
  return {
    expertProfileId,
    earnings,
    payouts,
    verifications,
    pan,
    panFailed: failed.includes("pan"),
    payoutsFrozen: frozen === null ? null : frozen > 0,
    strikes,
    collaborations,
  };
}
