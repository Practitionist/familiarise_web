/**
 * Admin Payout Management API
 * Approve, reject, or get details of specific payouts
 */

import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { z } from "zod";
import { readPayoutDetail } from "@/lib/api/operators";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { sessionRole } from "@/lib/auth/session-role";
import { reportSentryError } from "@/lib/observability/report";
import {
  assertTypedConfirm,
  typedConfirmShape,
} from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS, needsTypedConfirm } from "@/lib/ui/typed-confirm";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { logPaymentView, paymentViewOf } from "@/lib/backoffice/payment-views";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  approvePayout,
  rejectPayout,
  resolveParkedExpertPayout,
  GatewayPayoutAlreadyBoundError,
  ParkedPayoutGatewayCheckError,
  PayoutNotParkedError,
} from "@/lib/payments/payouts";
import { gatewayPayoutIdSchema } from "@/schemas/backoffice/payout-accounts";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/admin/payouts/[id]: one payout for its page. The names on the bank
 * account and the PAN go only to a viewer who decides payouts.
 */
export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    const auth = await requireBackofficeSurface("payouts.read");
    if (auth.error) return auth.error;

    const payout = await readPayoutDetail((await params).id, {
      seesNames: hasBackofficePermission(
        sessionRole(auth.session.user.role),
        "payouts.manage",
      ),
    });
    if (!payout) {
      return NextResponse.json({ error: "Payout not found" }, { status: 404 });
    }
    logPaymentView({
      ...paymentViewOf(req.headers),
      actorUserId: auth.session.user.id,
      screen: "payout",
      customerUserIds: [payout.expert.userId],
    });
    return NextResponse.json(withAmountCurrency(payout), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    reportSentryError(error, { subsystem: "admin", op: "payouts.read-one" });
    return NextResponse.json(
      { error: "Failed to fetch payout" },
      { status: 500 },
    );
  }
}

/**
 * POST /api/admin/payouts/[id]
 * Approve or reject a PENDING payout — including an above-cap instant payout
 * waiting for approval (#1771 row 6). `approvePayout()` moves real money, so
 * this is `payouts.manage` (ADMIN); both decisions need a reason and write one
 * OpsActionLog row after the service call (#1771 K-4).
 *
 * `resolve-not-paid` and `resolve-paid` settle a payout parked for
 * reconciliation, including one held on a gateway id the gateway does not
 * know: the first fails it and returns its earnings, the second binds a
 * gateway payout the gateway knows (`gatewayPayoutId`) that is this payout by
 * amount, currency, reference and fund account and is bound to no other payout,
 * so the status jobs settle it. Same permission, step-up, reason and audit row.
 */
export const POST = withOpsAction(
  "payouts.manage",
  (body) => `payout.${body.action}`,
  {
    action: z.enum(["approve", "reject", "resolve-not-paid", "resolve-paid"]),
    gatewayPayoutId: gatewayPayoutIdSchema.optional(),
    ...typedConfirmShape,
  },
  {
    mode: "gateway",
    target: ({ params }) => ({ kind: "ExpertPayout", id: params.id }),
    run: async ({ params, body, actor }) => {
      const payout = await prisma.expertPayout.findUnique({
        where: { id: params.id },
        select: { status: true, isInstant: true, amountPaise: true },
      });
      if (!payout) {
        throw new OpsRefusal("PAYOUT_NOT_FOUND", "Payout not found.", 404);
      }
      if (
        body.action === "resolve-not-paid" ||
        body.action === "resolve-paid"
      ) {
        const resolved = await resolveParked(() =>
          resolveParkedExpertPayout(params.id, parkedResolution(body)),
        );
        return {
          target: { kind: "ExpertPayout", id: params.id },
          before: {
            status: payout.status,
            needsReconciliation: true,
            amountPaise: resolved.amountPaise,
          },
          after: {
            payoutStatus: resolved.status,
            ...(body.action === "resolve-paid"
              ? { gatewayPayoutId: body.gatewayPayoutId }
              : {}),
          },
          response: { success: true, status: resolved.status },
        };
      }
      if (payout.status !== "PENDING") {
        throw notPending(payout.status);
      }
      try {
        if (body.action === "approve") {
          await approvePayout(params.id, actor.userId);
        } else {
          await rejectPayout(params.id, body.reason);
        }
      } catch (err) {
        // The service CAS lost to a concurrent decision: a state, not a fault.
        const msg = err instanceof Error ? err.message : "";
        if (/cannot be (approved|rejected)/.test(msg)) throw notPending(null);
        throw err;
      }
      const status = body.action === "approve" ? "APPROVED" : "CANCELLED";
      return {
        target: { kind: "ExpertPayout", id: params.id },
        before: {
          status: payout.status,
          isInstant: payout.isInstant,
          amountPaise: Number(payout.amountPaise),
        },
        after: { payoutStatus: status },
        response: {
          success: true,
          message:
            body.action === "approve"
              ? "Payout approved successfully"
              : "Payout rejected successfully",
        },
      };
    },
  },
  {
    stepUp: true,
    // An approval at or above the typed-confirm line carries APPROVE, refused before any audit row.
    precheck: async ({ body, params }) => {
      if (body.action !== "approve") return;
      const payout = await prisma.expertPayout.findUnique({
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

/** The operator's finding as the service takes it; binding needs the gateway's payout id. */
function parkedResolution(body: {
  action: string;
  reason: string;
  gatewayPayoutId?: string;
}) {
  if (body.action === "resolve-not-paid") {
    return { outcome: "NOT_PAID" as const, reason: body.reason };
  }
  if (!body.gatewayPayoutId) {
    throw new OpsRefusal(
      "GATEWAY_PAYOUT_ID_REQUIRED",
      "Give the RazorpayX payout id this payout was paid under.",
      400,
    );
  }
  return {
    outcome: "PAID" as const,
    gatewayPayoutId: body.gatewayPayoutId,
    reason: body.reason,
  };
}

/** Runs a parked-payout resolution, answering its refusals as states, not faults. */
async function resolveParked<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (
      err instanceof PayoutNotParkedError ||
      err instanceof GatewayPayoutAlreadyBoundError ||
      err instanceof ParkedPayoutGatewayCheckError
    ) {
      throw new OpsRefusal(err.code, err.message, 409);
    }
    throw err;
  }
}

function notPending(status: string | null) {
  return new OpsRefusal(
    "PAYOUT_NOT_PENDING",
    status
      ? `Only a pending payout can be decided (this one is ${status}).`
      : "Another decision on this payout landed first — reload the list.",
  );
}
