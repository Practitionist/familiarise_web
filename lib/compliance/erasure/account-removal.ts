import type { Db, PrismaLike } from "@/lib/prisma";
import { detachSessionAccessLogs } from "@/lib/auth/session-access-log";
import { isForeignKeyViolation } from "@/lib/db/pg-errors";
import {
  DECIDED_REPORT_STATUSES,
  supportRetainedHistoryCount,
} from "@/lib/support/erasure";
import { otherRequestOwes, owedErasureSteps } from "./request-completion";
import type { VendorStepOutcome } from "./vendor-step";

/** How long the ACCOUNT step waits before it looks again at the steps still owed. */
const RECHECK_MS = 60 * 60 * 1000;

/**
 * Records that cascade with the account row and that other people or our staff may be writing while
 * it is removed: complaints, undecided reports, reviews and our decisions to verify them.
 */
function othersRecordCounts(db: PrismaLike, userId: string) {
  const own = { expertProfile: { userId } };
  return [
    db.dpdpGrievance.count({ where: { userId } }),
    db.moderationReport.count({
      where: {
        OR: [{ targetUserId: userId }, { reportedById: userId }],
        status: { notIn: DECIDED_REPORT_STATUSES },
      },
    }),
    db.digitalProductReport.count({
      where: {
        OR: [{ product: own }, { reporterId: userId }],
        resolvedAt: null,
      },
    }),
    db.digitalProductReview.count({
      where: { OR: [{ product: own }, { buyerId: userId }] },
    }),
    db.expertReview.count({
      where: { OR: [own, { learnerProfile: { userId } }] },
    }),
    db.expertProfileVerification.count({
      where: { ...own, status: { not: "PENDING" } },
    }),
  ];
}

/**
 * Whether the erased account must stay as a pseudonymous row: money, tax, support or booking
 * history hangs off it, or deleting it would take somebody else's record or a file's only pointer
 * with it. `__tests__/fixtures/erasure-inventory.ts` lists every row this must answer for.
 */
export async function hasRetainedHistory(
  db: PrismaLike,
  userId: string,
): Promise<boolean> {
  const ownPlan = { expertProfile: { userId } };
  const counts = await Promise.all([
    db.payment.count({ where: { userId } }),
    db.referralCredit.count({ where: { userId } }),
    db.appointmentParticipant.count({
      where: { OR: [{ userId }, { removedByUserId: userId }] },
    }),
    db.appointmentFeedback.count({ where: { userId } }),
    db.rescheduleRequest.count({ where: { initiatedById: userId } }),
    db.rescheduleProposedTime.count({ where: { proposedById: userId } }),
    db.orgMembership.count({ where: { userId } }),
    db.invitation.count({ where: { inviterId: userId } }),
    db.collaborator.count({ where: { ...ownPlan, acceptedAt: { not: null } } }),
    db.digitalProductPurchase.count({ where: { buyerId: userId } }),
    db.expertCustomerRelationship.count({
      where: { OR: [ownPlan, { buyerUserId: userId }] },
    }),
    db.expertEarnings.count({ where: ownPlan }),
    db.organizationEarnings.count({ where: ownPlan }),
    db.expertPayout.count({ where: ownPlan }),
    db.tDSRecord.count({ where: ownPlan }),
    supportRetainedHistoryCount(db, userId),
    ...othersRecordCounts(db, userId),
    db.consultation.count({
      where: {
        OR: [{ requestedBy: { userId } }, { consultationPlan: ownPlan }],
      },
    }),
    db.mentorship.count({
      where: { OR: [{ requestedBy: { userId } }, { mentorshipPlan: ownPlan }] },
    }),
    db.webinar.count({ where: { webinarPlan: ownPlan } }),
    db.class.count({ where: { classPlan: ownPlan } }),
    db.referral.count({ where: { referredUserId: userId } }),
    // The scrub kept these plans' files; these plans cascade with the profile.
    db.consultationPlan.count({
      where: {
        ...ownPlan,
        OR: [{ organizationId: { not: null } }, { materials: { some: {} } }],
      },
    }),
    db.mentorshipPlan.count({
      where: {
        ...ownPlan,
        OR: [{ organizationId: { not: null } }, { materials: { some: {} } }],
      },
    }),
  ]);
  return counts.some((count) => count > 0);
}

/**
 * The last step of a self-service deletion: removes the scrubbed account row once no other step
 * is owed, because the rows under it are the only index to the files and vendor records. A row
 * that a kept record points at stays, pseudonymous, and the step still ends as sent. Their
 * erasure requests are not such a record: the database detaches them and keeps them.
 */
export async function removeErasedAccount(
  db: Db,
  erasureRequestId: string,
  userId: string,
  now: Date,
): Promise<VendorStepOutcome> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { erasedAt: true },
  });
  if (!user) return { kind: "sent" };
  if (!user.erasedAt) {
    return { kind: "failed", error: "The account has not been erased" };
  }
  const owed = await owedErasureSteps(db, erasureRequestId, {
    exceptVendor: "ACCOUNT",
  });
  const held: VendorStepOutcome = {
    kind: "held",
    until: new Date(now.getTime() + RECHECK_MS),
    reason: "Removed once every other step is confirmed",
  };
  if (owed.length > 0) return held;
  if (await hasRetainedHistory(db, userId)) return { kind: "sent" };
  if (await otherRequestOwes(db, userId, erasureRequestId)) return held;
  try {
    await db.$transaction(async (tx) => {
      // A new report, review or decision needs one of these rows, so one under way commits first and is counted.
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
      await tx.$queryRaw`SELECT 1 FROM "ExpertProfile" WHERE "userId" = ${userId} FOR UPDATE`;
      await tx.$queryRaw`
        SELECT 1 FROM "DigitalProduct" p JOIN "ExpertProfile" e ON e."id" = p."expertProfileId"
        WHERE e."userId" = ${userId} FOR UPDATE OF p`;
      await tx.$queryRaw`
        SELECT 1 FROM "ExpertProfileVerification" v JOIN "ExpertProfile" e ON e."id" = v."expertProfileId"
        WHERE e."userId" = ${userId} FOR UPDATE OF v`;
      const kept = await Promise.all(othersRecordCounts(tx, userId));
      if (kept.some((count) => count > 0)) return;
      await tx.user.deleteMany({
        where: { id: userId, erasedAt: { not: null } },
      });
      await detachSessionAccessLogs(tx, userId);
    });
  } catch (error) {
    // A record that must outlive the account points at it, so the pseudonymous row stays.
    if (!isForeignKeyViolation(error)) throw error;
  }
  return { kind: "sent" };
}
