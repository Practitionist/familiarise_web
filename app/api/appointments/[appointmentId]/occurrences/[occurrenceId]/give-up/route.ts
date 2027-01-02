import { NextResponse } from "next/server";

import { classSessionRoute } from "@/lib/booking/class-session-route";
import { giveUpMovedSession } from "@/lib/booking/moved-session-share";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";
import { GiveUpSessionSchema } from "@/schemas/seat-leave";

/**
 * POST { amountPaise, cancelledPaise, credit } — a learner who bought before the host moved
 * this session takes that one session's share back until it starts, and keeps
 * the seat.
 */
export async function POST(
  request: Request,
  {
    params,
  }: { params: Promise<{ appointmentId: string; occurrenceId: string }> },
) {
  return classSessionRoute(
    params,
    { hostOnly: false, op: "class-session-give-up" },
    async ({ actor, appointmentId, occurrenceId }) => {
      const shown = GiveUpSessionSchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!shown.success) {
        return NextResponse.json(
          { error: "Check the amount for this session, then confirm again." },
          { status: 400 },
        );
      }
      return NextResponse.json(
        withAmountCurrency(
          await giveUpMovedSession({
            appointmentId,
            occurrenceId,
            userId: actor.userId,
            shown: shown.data,
          }),
        ),
      );
    },
  );
}
