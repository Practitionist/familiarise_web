import * as z from "zod";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  GatewayPayoutAlreadyBoundError,
  ParkedPayoutGatewayCheckError,
  PayoutMakerCheckerError,
  PayoutNotParkedError,
  resolveParkedOrgPayout,
} from "@/lib/payments/payouts";
import { gatewayPayoutIdSchema } from "@/schemas/payouts";

/**
 * Settles an organisation payout parked for reconciliation, including one held
 * on a gateway id the gateway does not know. `not-paid` fails it and returns
 * its earnings; `paid` binds a gateway payout the gateway knows
 * (`gatewayPayoutId`) that is this payout by amount, currency, reference and
 * fund account and is bound to no other payout, so the status jobs settle it. ADMIN, step-up, a reason
 * and an ops log row; not by the admin who created the payout.
 */
export const POST = withOpsAction(
  "payouts.manage",
  (body) => `orgPayout.resolve-${body.outcome}`,
  {
    outcome: z.enum(["not-paid", "paid"]),
    gatewayPayoutId: gatewayPayoutIdSchema.optional(),
  },
  {
    mode: "gateway",
    target: ({ params }) => ({ kind: "OrganizationPayout", id: params.id }),
    run: async ({ params, body, actor }) => {
      if (body.outcome === "paid" && !body.gatewayPayoutId) {
        throw new OpsRefusal(
          "GATEWAY_PAYOUT_ID_REQUIRED",
          "Give the RazorpayX payout id this payout was paid under.",
          400,
        );
      }
      try {
        const resolved = await resolveParkedOrgPayout(
          params.id,
          actor.userId,
          body.outcome === "paid" && body.gatewayPayoutId
            ? {
                outcome: "PAID",
                gatewayPayoutId: body.gatewayPayoutId,
                reason: body.reason,
              }
            : { outcome: "NOT_PAID", reason: body.reason },
        );
        return {
          target: { kind: "OrganizationPayout", id: params.id },
          before: {
            status: "PROCESSING",
            needsReconciliation: true,
            amountPaise: resolved.amountPaise,
          },
          after: {
            payoutStatus: resolved.status,
            ...(body.outcome === "paid"
              ? { gatewayPayoutId: body.gatewayPayoutId }
              : {}),
          },
          response: { success: true, status: resolved.status },
        };
      } catch (err) {
        if (err instanceof PayoutMakerCheckerError) {
          throw new OpsRefusal(
            "PAYOUT_MAKER_CHECKER_VIOLATION",
            err.message,
            403,
          );
        }
        if (
          err instanceof PayoutNotParkedError ||
          err instanceof GatewayPayoutAlreadyBoundError ||
          err instanceof ParkedPayoutGatewayCheckError
        ) {
          throw new OpsRefusal(err.code, err.message, 409);
        }
        throw err;
      }
    },
  },
  { stepUp: true },
);
