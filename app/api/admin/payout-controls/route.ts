/**
 * GET   /api/admin/payout-controls — the stored payout controls, today's money sent on
 *       the expert rail and the paused experts; staff and admins read it.
 * PATCH /api/admin/payout-controls — an admin changes the automatic-approval limit or a
 *       cap (null switches a cap off): fresh sign-in, a reason, one ops log row.
 */
import { NextResponse } from "next/server";

import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  istDayWindow,
  PAYOUT_CONTROLS_ID,
  readPayoutControls,
  sentTodayPaise,
  updatePayoutControls,
} from "@/lib/payments/payouts/payout-controls";
import { payoutControlsPatchShape } from "@/schemas/payout-controls";

const NO_STORE = { "Cache-Control": "no-store" };
/** More paused experts than this is a list for a screen, not this summary. */
const PAUSED_EXPERTS_SHOWN = 200;

export async function GET() {
  const auth = await requireBackofficeSurface("payouts.read");
  if (auth.error) return auth.error;
  const now = new Date();
  const controls = await readPayoutControls(prisma);
  const pausedExperts = await prisma.expertProfile.findMany({
    where: { payoutsPausedAt: { not: null } },
    select: { id: true, payoutsPausedAt: true },
    orderBy: [{ payoutsPausedAt: "desc" }, { id: "asc" }],
    take: PAUSED_EXPERTS_SHOWN,
  });
  return NextResponse.json(
    {
      controls,
      today: {
        istDayStart: istDayWindow(now).start,
        sentPaise: await sentTodayPaise(prisma, now),
        platformDailyCapPaise: controls.platformDailyCapPaise,
      },
      pausedExperts: pausedExperts.map((p) => ({
        expertProfileId: p.id,
        pausedAt: p.payoutsPausedAt,
      })),
    },
    { headers: NO_STORE },
  );
}

export const PATCH = withOpsAction(
  "payouts.manage",
  "payoutControls.update",
  payoutControlsPatchShape,
  {
    mode: "tx",
    run: async (tx, { body }) => {
      const { before, after } = await updatePayoutControls(tx, {
        autoApproveLimitPaise: body.autoApproveLimitPaise,
        perPayoutCapPaise: body.perPayoutCapPaise,
        platformDailyCapPaise: body.platformDailyCapPaise,
        expertDailyCapPaise: body.expertDailyCapPaise,
      });
      return {
        target: { kind: "PlatformPayoutConfig", id: PAYOUT_CONTROLS_ID },
        before: { ...before },
        after: { ...after },
        response: { controls: await readPayoutControls(tx) },
      };
    },
  },
  { stepUp: true, strictBody: true, serializable: true },
);
