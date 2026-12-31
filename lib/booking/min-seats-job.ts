import { NextRequest } from "next/server";
import { z } from "zod";

import { assertMoneyDoorsOpen } from "@/lib/backoffice/maintenance-gate";
import { grantTooFewSeatsCancel } from "@/lib/booking/platform-cancel";
import {
  minSeatsDueWhere,
  settleMinSeats,
  type MinSeatsEvent,
  type MinSeatsRun,
} from "@/lib/booking/min-seats";
import { TOO_FEW_SEATS_REASON } from "@/lib/booking/min-seats-rules";
import { startDeadline } from "@/lib/cron/run-deadline";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import prisma, { type PrismaLike } from "@/lib/prisma";

const refusalSchema = z.object({
  error: z.string().optional(),
  code: z.string().optional(),
});

/** Cancels one event through the participant cancel route, granted for this request object alone. */
async function cancelForTooFewSeats(event: MinSeatsEvent): Promise<boolean> {
  await assertMoneyDoorsOpen();
  const { POST: cancelAppointment } =
    await import("@/app/api/appointments/[appointmentId]/cancel/route");
  const request = new NextRequest(
    `https://internal.invalid/api/appointments/${event.appointmentId}/cancel`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "OTHER", notes: TOO_FEW_SEATS_REASON }),
    },
  );
  grantTooFewSeatsCancel(request, {
    hostUserId: event.host.userId,
    expertProfileId: event.host.expertProfileId,
  });
  const response = await cancelAppointment(request, {
    params: Promise.resolve({ appointmentId: event.appointmentId }),
  });
  if (response.ok) return true;
  const body = refusalSchema.safeParse(await response.json().catch(() => ({})));
  const code = body.success ? body.data.code : undefined;
  if (code === "MIN_SEATS_SETTLED") return false;
  throw new Error(
    `cancel answered ${response.status} ${code ?? ""} ${body.success ? (body.data.error ?? "") : ""}`.trim(),
  );
}

/** Any unsettled event close enough to need a look; the job is idle without one. */
export async function hasMinSeatsWork(
  db: Pick<PrismaLike, "appointment">,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const row = await db.appointment.findFirst({
    where: minSeatsDueWhere(now),
    select: { id: true },
  });
  return row !== null;
}

/** Fail-closed: the cancel owes refunds, so two runs never overlap. */
export async function runMinSeats(): Promise<MinSeatsRun> {
  return withCronLock("settle-min-seats", { failMode: "closed" }, async () => {
    const deadline = startDeadline();
    return settleMinSeats({
      db: prisma,
      now: new Date(),
      inTx: (write) => prisma.$transaction(write, { timeout: 15_000 }),
      cancel: cancelForTooFewSeats,
      pastDeadline: () => deadline(),
    });
  });
}
