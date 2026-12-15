import { Prisma, type ModerationReportStatus } from "@prisma/client";
import type { Db, Tx } from "@/lib/prisma";

export const ERASED_SUPPORT_TEXT = "[erased]";

/** A report staff have decided; until then its reporter's words are what they decide on. */
export const DECIDED_REPORT_STATUSES: ModerationReportStatus[] = [
  "DISMISSED",
  "ACTION_TAKEN",
];

/** What is left of the text of a report whose reporter was erased. */
export const ERASED_REPORT_TEXT = {
  reason: ERASED_SUPPORT_TEXT,
  description: null,
  contentText: null,
};

/**
 * Support and moderation rows that a hard delete cannot remove: decisions,
 * evidence, recommendations, attachments and chat-access grants restrict their
 * case and author, a case's event history restricts the case, and a moderation
 * action restricts its report. An account with any of these takes the scrub
 * path instead.
 */
export async function supportRetainedHistoryCount(
  db: Pick<
    Db,
    | "supportCase"
    | "supportCaseEvidenceRequest"
    | "supportCaseAttachment"
    | "supportCaseDecision"
    | "supportFinancialRecommendation"
    | "supportCaseChatAccess"
    | "moderationAction"
  >,
  userId: string,
): Promise<number> {
  const [
    cases,
    evidence,
    attachments,
    decisions,
    recommendations,
    grants,
    moderationActions,
  ] = await Promise.all([
    db.supportCase.count({
      where: {
        OR: [{ requesterUserId: userId }, { submitterUserId: userId }],
        AND: {
          OR: [
            { decisions: { some: {} } },
            { evidenceRequests: { some: {} } },
            { attachments: { some: {} } },
            { recommendations: { some: {} } },
            { chatAccess: { some: {} } },
            { events: { some: {} } },
          ],
        },
      },
    }),
    db.supportCaseEvidenceRequest.count({
      where: {
        OR: [{ recipientUserId: userId }, { requestedById: userId }],
      },
    }),
    db.supportCaseAttachment.count({ where: { uploadedById: userId } }),
    db.supportCaseDecision.count({ where: { decidedById: userId } }),
    db.supportFinancialRecommendation.count({
      where: { OR: [{ proposedById: userId }, { decidedById: userId }] },
    }),
    db.supportCaseChatAccess.count({ where: { grantedById: userId } }),
    db.moderationAction.count({
      where: {
        report: { OR: [{ reportedById: userId }, { targetUserId: userId }] },
      },
    }),
  ]);
  return (
    cases +
    evidence +
    attachments +
    decisions +
    recommendations +
    grants +
    moderationActions
  );
}

/**
 * Redacts the user's support free text, contact details and attachment names,
 * and the free text of the decided reports they filed and of the reports that
 * name them (and the notes on their actions), inside the scrub transaction.
 * Their unconfirmed uploads are tombstoned; confirmed attachments stay for the
 * evidence purge, and decision explanations for good: the database keeps
 * decisions immutable.
 */
export async function scrubSupportPiiTx(tx: Tx, userId: string): Promise<void> {
  const ownCases = {
    OR: [{ requesterUserId: userId }, { submitterUserId: userId }],
  };
  await tx.supportCase.updateMany({
    where: ownCases,
    data: {
      title: "Erased support case",
      description: ERASED_SUPPORT_TEXT,
      callbackPhone: null,
      callbackWindow: null,
      externalRequesterEmail: null,
      externalRequesterName: null,
    },
  });
  await tx.supportCaseMessage.updateMany({
    where: {
      OR: [
        { authorUserId: userId },
        {
          authorUserId: null,
          sender: "USER",
          case: { submitterUserId: userId, ownershipScope: "PERSONAL" },
        },
      ],
    },
    data: { body: ERASED_SUPPORT_TEXT, metadata: Prisma.DbNull },
  });
  await tx.supportCaseEvidenceRequest.updateMany({
    where: { recipientUserId: userId, responseBody: { not: null } },
    data: { responseBody: ERASED_SUPPORT_TEXT },
  });
  // Reports and their actions stay as structured facts; only the free text goes.
  // Written first, so a decision under way lands before the next write or re-reads the erasure.
  await tx.moderationReport.updateMany({
    where: {
      reportedById: userId,
      status: { notIn: DECIDED_REPORT_STATUSES },
    },
    data: { updatedAt: new Date() },
  });
  await tx.moderationReport.updateMany({
    where: { reportedById: userId, status: { in: DECIDED_REPORT_STATUSES } },
    data: ERASED_REPORT_TEXT,
  });
  await tx.moderationReport.updateMany({
    where: { targetUserId: userId },
    data: { contentText: null },
  });
  await tx.moderationAction.updateMany({
    where: {
      report: { OR: [{ reportedById: userId }, { targetUserId: userId }] },
      notes: { not: null },
    },
    data: { notes: null },
  });
  await tx.supportCaseEvidenceRequest.updateMany({
    where: { requestedById: userId },
    data: { prompt: ERASED_SUPPORT_TEXT },
  });
  // An upload never confirmed is no evidence; its tombstone fails a late confirm and frees the object for the orphan sweep.
  await tx.supportCaseAttachment.updateMany({
    where: { uploadedById: userId, completedAt: null, deletedAt: null },
    data: { deletedAt: new Date() },
  });
  await tx.supportCaseAttachment.updateMany({
    where: { uploadedById: userId },
    data: { originalName: ERASED_SUPPORT_TEXT },
  });
}
