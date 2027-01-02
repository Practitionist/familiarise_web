/**
 * GET reads the payout controls, today's money sent, what is on its way and the paused experts (staff and
 * admins; who paused each, and why, for admins);
 * PATCH changes the limit or a cap (null is no cap): admins, fresh sign-in, a reason, one ops log row.
 */
import { NextResponse } from "next/server";

import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { sessionRole } from "@/lib/auth/session-role";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  istDayWindow,
  PAYOUT_CONTROLS_ID,
  payoutsOnTheirWay,
  readPayoutControls,
  sentTodayPaise,
  updatePayoutControls,
} from "@/lib/payments/payouts/payout-controls";
import { payoutControlsPatchShape } from "@/schemas/payout-controls";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const NO_STORE = { "Cache-Control": "no-store" };
/** More paused experts than this is a list for a screen, not this summary. */
const PAUSED_EXPERTS_SHOWN = 200;

/** The newest pause of each expert, by profile id: who and why. */
async function pausesBy(profileIds: string[]) {
  const rows = await prisma.opsActionLog.findMany({
    where: {
      action: "payouts.expertPause",
      targetKind: "ExpertProfile",
      targetId: { in: profileIds },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    distinct: ["targetId"],
    select: { targetId: true, reason: true, actor: { select: { name: true } } },
  });
  return new Map(rows.map((r) => [r.targetId, r]));
}

export async function GET() {
  const auth = await requireBackofficeSurface("payouts.read");
  if (auth.error) return auth.error;
  const now = new Date();
  const controls = await readPayoutControls(prisma);
  const paused = await prisma.expertProfile.findMany({
    where: { payoutsPausedAt: { not: null } },
    select: {
      id: true,
      userId: true,
      payoutsPausedAt: true,
      user: { select: { name: true } },
    },
    orderBy: [{ payoutsPausedAt: "desc" }, { id: "asc" }],
    take: PAUSED_EXPERTS_SHOWN,
  });
  // The log is an admin's to read; staff read only their own rows.
  const decides = hasBackofficePermission(
    sessionRole(auth.session.user.role),
    "payouts.manage",
  );
  const pauses =
    decides && paused.length > 0
      ? await pausesBy(paused.map((p) => p.id))
      : null;
  const { count, totalPaise } = await payoutsOnTheirWay(prisma);
  return NextResponse.json(
    withAmountCurrency({
      controls,
      today: {
        istDayStart: istDayWindow(now).start,
        sentPaise: await sentTodayPaise(prisma, now),
        platformDailyCapPaise: controls.platformDailyCapPaise,
      },
      onTheirWay: { count, totalPaise },
      pausedExperts: paused.map((p) => ({
        expertProfileId: p.id,
        userId: p.userId,
        name: p.user.name,
        pausedAt: p.payoutsPausedAt,
        pausedBy: pauses?.get(p.id)?.actor?.name ?? null,
        reason: pauses?.get(p.id)?.reason ?? null,
      })),
    }),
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
