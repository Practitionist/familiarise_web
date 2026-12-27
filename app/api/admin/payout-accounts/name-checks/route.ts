/**
 * The payout accounts whose holder name waits for an administrator, and the decision on one.
 * GET lists those under review or refused, each with the stamp of its evidence; POST approves or
 * refuses one by compare-and-set on its name check and that evidence. ADMIN, step-up, a reason
 * and an ops log row for every decision.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma, { type Tx } from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { readPageParams } from "@/lib/backoffice/list-paging";
import { reportSentryError } from "@/lib/observability/report";
import { lockExpertPayoutDefault } from "@/lib/payments/payouts/payout-account-change";
import { confirmedPanName } from "@/lib/payments/payouts/payout-account-name-check";
import { NAME_MATCH_REVIEW_MIN } from "@/lib/payments/payouts/holder-name-match";
import {
  accountNameEvidenceVersion,
  REVIEW_VERSION,
} from "@/lib/payments/payouts/review-versions";
import { idSchema } from "@/schemas/common/id";

const AWAITING_DECISION = ["NEEDS_REVIEW", "REFUSED"] as const;

const NAME_CHECK_CHANGED_COPY =
  "This account's name check changed while you were reviewing it. Reload and check again.";

/** The ₹1 the expert sent from the account, with a name at or above the review line. */
const isProvenClose = (account: {
  fundAccountValidationId: string | null;
  nameMatchScore: number | null;
}): boolean =>
  account.fundAccountValidationId !== null &&
  account.nameMatchScore !== null &&
  account.nameMatchScore >= NAME_MATCH_REVIEW_MIN;

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("payouts.manage");
  if (auth.error) return auth.error;
  try {
    const { limit, skip } = readPageParams(req.nextUrl.searchParams);
    const where = { nameCheck: { in: [...AWAITING_DECISION] } };
    const rows = await prisma.payoutAccount.findMany({
      relationLoadStrategy: "join",
      where,
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      skip,
      take: limit,
      select: {
        id: true,
        expertProfileId: true,
        accountType: true,
        bankName: true,
        accountNumberLast4: true,
        ifscCode: true,
        upiId: true,
        accountHolderName: true,
        bankRegisteredName: true,
        nameMatchScore: true,
        nameCheck: true,
        nameDecidedAt: true,
        nameEvidenceCaseId: true,
        nameDecisionReason: true,
        fundAccountValidationId: true,
        isDefault: true,
        updatedAt: true,
        expertProfile: {
          select: {
            userId: true,
            user: { select: { name: true } },
            taxInfo: {
              select: {
                panHolderName: true,
                panLast4: true,
                isPanVerified: true,
              },
            },
          },
        },
        nameDocument: {
          select: {
            id: true,
            caseId: true,
            originalName: true,
            mimeType: true,
          },
        },
        // The files an approval may name: this account's own case, finished and still on file.
        nameEvidenceCase: {
          select: {
            attachments: {
              where: { completedAt: { not: null }, deletedAt: null },
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              select: { id: true, originalName: true, uploadedById: true },
            },
          },
        },
      },
    });
    const total = await prisma.payoutAccount.count({ where });
    const waiting = await prisma.payoutAccount.count({
      where: { nameCheck: "NEEDS_REVIEW" },
    });
    return NextResponse.json({
      total,
      /** The ones nobody has answered; a refused account stays listed so it can be looked at again. */
      waiting,
      accounts: rows.map((account) => {
        const {
          expertProfile,
          nameEvidenceCase,
          fundAccountValidationId,
          ...row
        } = account;
        const panHolderName = expertProfile.taxInfo?.panHolderName ?? null;
        return {
          ...row,
          userId: expertProfile.userId,
          expertName: expertProfile.user.name,
          panHolderName,
          panConfirmed: expertProfile.taxInfo?.isPanVerified ?? false,
          /** False when only a document from the expert can support an approval. */
          provenClose: isProvenClose(account),
          /** Whether the ₹1 the expert sent from it proved they hold it. */
          rupeeProven: fundAccountValidationId !== null,
          documents: (nameEvidenceCase?.attachments ?? [])
            .filter((file) => file.uploadedById === expertProfile.userId)
            .map(({ id, originalName }) => ({ id, originalName })),
          panLast4: expertProfile.taxInfo?.panLast4 ?? null,
          // Sent back with the decision, so evidence changed since this list loaded is refused.
          evidenceVersion: accountNameEvidenceVersion({
            ...row,
            panHolderName,
          }),
        };
      }),
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "admin",
      op: "GET /api/admin/payout-accounts/name-checks",
    });
    return NextResponse.json(
      { error: "Could not load the accounts waiting for a name decision." },
      { status: 500 },
    );
  }
}

/**
 * The cheque or statement must be the expert's own upload, still on file, in the case the expert
 * opened for this account.
 */
async function requireExpertDocument(
  tx: Tx,
  documentId: string | undefined,
  expertUserId: string,
  evidenceCaseId: string | null,
): Promise<string> {
  const document = documentId
    ? await tx.supportCaseAttachment.findFirst({
        where: {
          id: documentId,
          uploadedById: expertUserId,
          completedAt: { not: null },
          deletedAt: null,
        },
        select: { id: true, caseId: true },
      })
    : null;
  if (!document) {
    throw new OpsRefusal(
      "DOCUMENT_REQUIRED",
      "Approving this name needs a cancelled cheque or bank statement the expert uploaded to a support case.",
      422,
    );
  }
  if (document.caseId !== evidenceCaseId) {
    throw new OpsRefusal(
      "DOCUMENT_NOT_FROM_ACCOUNT_CASE",
      "This document is not from the case opened for this payout account.",
      422,
    );
  }
  return document.id;
}

export const POST = withOpsAction(
  "payouts.manage",
  (body) =>
    body.decision === "APPROVE"
      ? "payoutAccount.name.approve"
      : "payoutAccount.name.refuse",
  {
    payoutAccountId: idSchema,
    decision: z.enum(["APPROVE", "REFUSE"]),
    reviewedEvidenceVersion: z.string().regex(REVIEW_VERSION),
    documentId: idSchema.optional(),
    // What the administrator saw the document to be; required whenever a document is recorded.
    documentType: z.enum(["CANCELLED_CHEQUE", "BANK_STATEMENT"]).optional(),
  },
  {
    mode: "tx",
    run: async (tx, { body, actor }) => {
      const found = await tx.payoutAccount.findUnique({
        where: { id: body.payoutAccountId },
        select: { expertProfileId: true },
      });
      if (!found) {
        throw new OpsRefusal("NOT_FOUND", "No such payout account.", 404);
      }
      await lockExpertPayoutDefault(tx, found.expertProfileId);
      const account = await tx.payoutAccount.findUniqueOrThrow({
        where: { id: body.payoutAccountId },
        select: {
          nameCheck: true,
          nameMatchScore: true,
          bankRegisteredName: true,
          nameEvidenceCaseId: true,
          fundAccountValidationId: true,
          expertProfile: { select: { userId: true } },
        },
      });
      const from = account.nameCheck;
      if (from !== "NEEDS_REVIEW" && from !== "REFUSED") {
        throw new OpsRefusal(
          "NOT_AWAITING_DECISION",
          "This account's name is not waiting for a decision.",
        );
      }
      // No expert is paid before the PAN, and so the name the decision is about, is confirmed.
      const panName = await confirmedPanName(tx, found.expertProfileId);
      if (!panName) {
        throw new OpsRefusal(
          "PAN_NOT_CONFIRMED",
          "The expert's PAN is not confirmed, so there is no name to decide against.",
        );
      }
      if (
        accountNameEvidenceVersion({ ...account, panHolderName: panName }) !==
        body.reviewedEvidenceVersion
      ) {
        throw new OpsRefusal("NAME_CHECK_CHANGED", NAME_CHECK_CHANGED_COPY);
      }
      const approve = body.decision === "APPROVE";
      // Without a document, only the ₹1 the expert sent from the account, with a name at or above
      // the review line, shows whose account it is; a document is recorded whenever one is named.
      const provenClose = isProvenClose(account);
      const nameDocumentId =
        approve && (!provenClose || body.documentId)
          ? await requireExpertDocument(
              tx,
              body.documentId,
              account.expertProfile.userId,
              account.nameEvidenceCaseId,
            )
          : null;
      if (nameDocumentId && !body.documentType) {
        throw new OpsRefusal(
          "DOCUMENT_TYPE_REQUIRED",
          "Say whether the document is a cancelled cheque or a bank statement.",
          422,
        );
      }
      const documentType = nameDocumentId ? body.documentType : undefined;
      const decided = await tx.payoutAccount.updateMany({
        where: {
          id: body.payoutAccountId,
          nameCheck: from,
          bankRegisteredName: account.bankRegisteredName,
          nameMatchScore: account.nameMatchScore,
          fundAccountValidationId: account.fundAccountValidationId,
        },
        data: {
          nameCheck: approve ? "APPROVED" : "REFUSED",
          isVerified: approve,
          nameDecidedById: actor.userId,
          nameDecidedAt: new Date(),
          nameDecisionReason: body.reason,
          nameDocumentId,
        },
      });
      if (decided.count === 0) {
        throw new OpsRefusal("NAME_CHECK_CHANGED", NAME_CHECK_CHANGED_COPY);
      }
      const after = approve ? "APPROVED" : "REFUSED";
      return {
        target: { kind: "PayoutAccount", id: body.payoutAccountId },
        before: {
          nameCheck: from,
          nameMatchScore: account.nameMatchScore,
          bankRegisteredName: account.bankRegisteredName,
          panHolderName: panName,
        },
        after: { nameCheck: after, nameDocumentId, documentType },
        response: { nameCheck: after, isVerified: approve },
      };
    },
  },
  { stepUp: true },
);
