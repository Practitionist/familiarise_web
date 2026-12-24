import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  approveOrgPayout,
  PayoutValidationError,
} from "@/lib/payments/payouts/org-payout-service";
import { PayoutMakerCheckerError } from "@/lib/payments/payouts/shared-lifecycle";
import prisma from "@/lib/prisma";
import {
  assertTypedConfirm,
  typedConfirmShape,
} from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS, needsTypedConfirm } from "@/lib/ui/typed-confirm";

/** A Familiarise admin's co-approval of an org payout the org already approved; ADMIN, step-up, reason. */
export const POST = withOpsAction(
  "payouts.manage",
  "orgPayout.approve",
  typedConfirmShape,
  {
    mode: "tx",
    run: async (tx, { params, actor }) => {
      let approved: Awaited<ReturnType<typeof approveOrgPayout>>;
      try {
        approved = await approveOrgPayout(params.id, actor.userId, tx);
      } catch (err) {
        if (err instanceof PayoutMakerCheckerError) {
          throw new OpsRefusal(err.code, err.message, 403);
        }
        if (err instanceof PayoutValidationError) {
          throw new OpsRefusal(
            "ORG_PAYOUT_NOT_APPROVABLE",
            err.message,
            err.httpStatus,
          );
        }
        throw err;
      }
      return {
        target: { kind: "OrganizationPayout", id: params.id },
        before: { status: "PENDING", ...approved },
        after: { status: "APPROVED" },
        response: { status: "APPROVED" },
      };
    },
  },
  {
    stepUp: true,
    // A co-approval at or above the typed-confirm line carries APPROVE, refused before any audit row.
    precheck: async ({ body, params }) => {
      const payout = await prisma.organizationPayout.findUnique({
        where: { id: params.id },
        select: { amountPaise: true },
      });
      assertTypedConfirm(
        body.confirm,
        TYPED_CONFIRM_WORDS.approve,
        payout !== null && needsTypedConfirm(payout.amountPaise),
      );
    },
  },
);
