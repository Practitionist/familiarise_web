import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import {
  endClassEarly,
  previewClassEndEarly,
} from "@/lib/booking/class-end-early";
import {
  answerClassMove,
  hostedClassOrRefusal,
} from "@/lib/booking/class-move-route";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const BodySchema = z.object({
  expectedRefundPaise: z.number().int().nonnegative(),
});

type Params = Promise<{ appointmentId: string }>;

const FAILED = "Couldn't end the class. Try again in a moment.";

/** GET — what ending the class now would do: sessions held, and what goes back to how many seats, or why it can't end. */
export async function GET(_request: Request, { params }: { params: Params }) {
  const { appointmentId } = await params;
  const gate = await hostedClassOrRefusal(appointmentId);
  if ("refusal" in gate) return gate.refusal;
  return await answerClassMove(
    {
      appointmentId,
      userId: gate.session.user.id,
      op: "class-end-early-preview",
      failed: "Couldn't work out what goes back. Try again in a moment.",
    },
    async () =>
      NextResponse.json(
        withAmountCurrency({
          ...(await previewClassEndEarly(gate.hosted)),
          // An operator's end is recorded under the operator and strikes nobody.
          strike: gate.host === "expert",
        }),
        { headers: { "Cache-Control": "private, no-store" } },
      ),
  );
}

/**
 * POST { expectedRefundPaise } — the host ends the class. Bound to the figure they were shown; a repeat after it ended
 * answers the same and refunds nothing again, so it needs no Idempotency-Key.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Params },
) {
  const { appointmentId } = await params;
  const gate = await hostedClassOrRefusal(appointmentId);
  if ("refusal" in gate) return gate.refusal;
  const userId = gate.session.user.id;
  return await answerClassMove(
    { appointmentId, userId, op: "class-end-early", failed: FAILED },
    async () => {
      const body = BodySchema.safeParse(await request.json().catch(() => null));
      if (!body.success) {
        return NextResponse.json(
          { error: "Send the refund you were shown (expectedRefundPaise)." },
          { status: 400 },
        );
      }
      return NextResponse.json(
        withAmountCurrency(
          await endClassEarly({
            hosted: gate.hosted,
            actorUserId: userId,
            byExpert: gate.host === "expert",
            expectedRefundPaise: body.data.expectedRefundPaise,
          }),
        ),
      );
    },
  );
}
