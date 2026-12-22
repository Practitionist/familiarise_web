/**
 * POST /api/admin/payouts/process — disburse every APPROVED payout within a
 * request-bound run, whoever approved it. ADMIN, step-up, a reason, the typed PAY (always: a run
 * pays many payouts) and an ops log row.
 * A retry is safe: each payout leaves APPROVED through its own CAS claim.
 */

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { requiredConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import {
  processApprovedPayouts,
  REQUEST_PAYOUT_RUN_BOUNDS,
} from "@/lib/payments/payouts";

export const POST = withOpsAction(
  "payouts.manage",
  "payout.process",
  requiredConfirmShape(TYPED_CONFIRM_WORDS.pay),
  {
    mode: "gateway",
    target: () => ({ kind: "PayoutRun", id: "approved" }),
    run: async ({ actor }) => {
      await assertMoneyOpsBudget(actor.userId);
      // A short lock and run budget keep the payout lock from
      // outliving a Lambda killed at its limit; unstarted payouts stay APPROVED.
      const results = await processApprovedPayouts(REQUEST_PAYOUT_RUN_BOUNDS);
      const successful = results.filter((r) => r.success).length;
      const failed = results.filter((r) => !r.success).length;
      return {
        target: { kind: "PayoutRun", id: "approved" },
        after: { processed: results.length, successful, failed },
        response: {
          success: true,
          processed: results.length,
          successful,
          failed,
          results,
        },
      };
    },
  },
  { stepUp: true },
);
