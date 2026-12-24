import { NextResponse } from "next/server";
import { z } from "zod";

import {
  answerClassMove,
  extraParentOrRefusal,
} from "@/lib/booking/class-move-route";
import { cancelExtraSession } from "@/lib/booking/extra-session-doors";

/**
 * POST — the host cancels an extra session that has not started. Its place is
 * given back, nothing is owed, and its learners are told. A repeat answers the
 * same and tells nobody again, so it needs no Idempotency-Key.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ appointmentId: string; extraId: string }> },
) {
  const { appointmentId, extraId } = await params;
  const gate = await extraParentOrRefusal(appointmentId);
  if ("refusal" in gate) return gate.refusal;
  if (!z.string().uuid().safeParse(extraId).success) {
    return NextResponse.json(
      { error: "Extra session not found" },
      { status: 404 },
    );
  }
  const userId = gate.session.user.id;
  return await answerClassMove(
    {
      appointmentId,
      userId,
      op: "extra-session-cancel",
      failed: "Couldn't cancel the extra session. Try again in a moment.",
    },
    async () =>
      NextResponse.json(
        await cancelExtraSession({
          parent: gate.parent,
          extraId,
          actorUserId: userId,
        }),
      ),
  );
}
