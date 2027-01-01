import { NextResponse } from "next/server";
import { z } from "zod";

import { classSessionRoute } from "@/lib/booking/class-session-route";
import { giveUpMovedSession } from "@/lib/booking/moved-session-share";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

/** The share the learner's dialog showed; a different one now is refused, never sent. */
const BodySchema = z.object({
  amountPaise: z.number().int().nonnegative(),
  credit: z.boolean(),
});

/**
 * POST { amountPaise, credit } — a learner who bought before the host moved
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
      const shown = BodySchema.safeParse(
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
