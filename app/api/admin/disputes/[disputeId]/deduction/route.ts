/**
 * POST /api/admin/disputes/[disputeId]/deduction — an operator records what
 * the bank took on a dispute decided against the platform with no figure,
 * read from the gateway's dashboard. It runs the same fill and settlement as
 * a replayed webhook, through the same compare-and-set.
 */
import prisma from "@/lib/prisma";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { recordDeductionShape } from "@/lib/backoffice/dispute-deduction";
import {
  DisputeDeductionRefusal,
  recordDeductionMismatch,
  recordDisputeDeductionTx,
  reportConsultantClawbackPage,
} from "@/app/api/webhooks/utils";

export const POST = withOpsAction(
  "disputes.manage",
  "dispute.record-deduction",
  recordDeductionShape,
  {
    mode: "tx",
    run: async (tx, { body, params }) => {
      try {
        const recorded = await recordDisputeDeductionTx(
          tx,
          params.disputeId,
          body.deductedAmountPaise,
        );
        const { settlement } = recorded;
        return {
          target: { kind: "Dispute", id: params.disputeId },
          before: { deductedAmountPaise: null },
          after: {
            deductedAmountPaise: recorded.deductedAmountPaise,
            evidence: body.evidence,
          },
          response: {
            success: true,
            deductedAmountPaise: recorded.deductedAmountPaise,
          },
          afterCommit: async () => {
            if (settlement.deductionMismatch) {
              await recordDeductionMismatch(settlement.deductionMismatch);
            }
            if (settlement.consultantClawbackPage) {
              reportConsultantClawbackPage(settlement.consultantClawbackPage);
            }
          },
        };
      } catch (error) {
        if (error instanceof DisputeDeductionRefusal) {
          throw new OpsRefusal(error.code, error.message, error.status);
        }
        throw error;
      }
    },
  },
  {
    stepUp: true,
    serializable: true,
    secondApprover: {
      route: "/api/admin/disputes/[disputeId]/deduction",
      target: ({ params }) => ({ kind: "Dispute", id: params.disputeId }),
      // A figure decides how much of the disputed amount is refunded or booked as lost.
      amountPaise: async (_body, { params }) => {
        const dispute = await prisma.dispute.findUnique({
          where: { id: params.disputeId },
          select: { amountPaise: true },
        });
        return dispute ? Number(dispute.amountPaise) : Infinity;
      },
    },
  },
);
