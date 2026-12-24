import { NextRequest } from "next/server";
import { z } from "zod";

import prisma from "@/lib/prisma";
import { assertMoneyDoorsOpen } from "@/lib/backoffice/maintenance-gate";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import type {
  OpsActor,
  RecordOpsIntent,
} from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  grantPlatformCancel,
  platformCancelCharges,
} from "@/lib/booking/platform-cancel";
import {
  assertBoundedRefund,
  lockStaffRefunds,
  type RefundCharge,
} from "@/lib/support/money-policy";
import type { CancellationReason } from "@prisma/client";
import { UserRoleEnum } from "@/schemas/user";
import { POST as cancelAppointment } from "@/app/api/appointments/[appointmentId]/cancel/route";

const CancelRefusal = z.object({
  error: z.string().optional(),
  code: z.string().optional(),
});

/** The participant cancel route's body, with the refund the operator confirmed. */
export interface PlatformCancelBody {
  reason?: CancellationReason;
  notes?: string;
  /** Read only for a 1:1; a class or webinar prices every seat itself. */
  expectedRefundPaise: number;
  expectedCreditRestoresInFull?: boolean;
  expectedPaid?: boolean;
}

export interface PlatformCancelled {
  /** The cancel route's own answer. */
  payload: unknown;
  charges: RefundCharge[];
  /** Frees the staff refund lock; the door runs it once its audit row is written. */
  release: () => Promise<void>;
}

/**
 * The one way an operator who is not a party cancels a booking: throttled, refused while the money doors are
 * closed, held to the bounded refund policy, then the participant cancel route under a one-request grant.
 */
export async function runPlatformCancel(
  appointmentId: string,
  body: PlatformCancelBody,
  door: {
    actor: OpsActor;
    opsActionId: string;
    recordIntent: RecordOpsIntent;
  },
): Promise<PlatformCancelled> {
  await assertMoneyOpsBudget(door.actor.userId);
  await assertMoneyDoorsOpen();
  const operator = {
    userId: door.actor.userId,
    role: UserRoleEnum.parse(door.actor.role),
  };
  const release = await lockStaffRefunds(operator);
  const charges = await platformCancelCharges(
    appointmentId,
    body.expectedRefundPaise,
  )
    .then(async (priced) => {
      await assertBoundedRefund(prisma, operator, priced);
      return priced;
    })
    .catch(async (error: unknown) => {
      await release();
      throw error;
    });
  // Under the lock and before money can move, a STAFF cancel reserves the refunds it
  // priced on its own audit row, so the rolling limit counts them whatever happens next.
  if (operator.role === "STAFF") {
    await door
      .recordIntent({
        reservedPaise: charges.reduce((sum, c) => sum + c.newPaise, 0),
      })
      .catch(async (error: unknown) => {
        await release();
        throw error;
      });
  }
  // Once the cancel route ran, money may have moved: an unknown outcome
  // keeps the lock to its TTL rather than let another refund pass uncounted.
  const payload = await cancelUnderGrant(
    appointmentId,
    body,
    door.opsActionId,
    release,
  );
  return { payload, charges, release };
}

async function cancelUnderGrant(
  appointmentId: string,
  body: PlatformCancelBody,
  opsActionId: string,
  release: () => Promise<void>,
): Promise<unknown> {
  const request = new NextRequest(
    `https://internal.invalid/api/appointments/${appointmentId}/cancel`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  grantPlatformCancel(request, opsActionId);
  const response = await cancelAppointment(request, {
    params: Promise.resolve({ appointmentId }),
  });
  const payload: unknown = await response.json().catch(() => ({}));
  if (response.ok) return payload;
  // A 4xx refusal is decided before the cancel commits; a 5xx outcome is unknown.
  if (response.status < 500) await release();
  const refusal = CancelRefusal.safeParse(payload);
  throw new OpsRefusal(
    (refusal.success && refusal.data.code) || "CANCEL_REFUSED",
    (refusal.success && refusal.data.error) ||
      "The booking could not be cancelled.",
    response.status,
    undefined,
    // A 4xx releases the reservation; an unknown outcome keeps it counted.
    response.status < 500 ? { reservedPaise: 0 } : undefined,
  );
}
