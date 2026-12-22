// Creates the subscription with its first-cycle window and frozen
// entitlement, plus the placeholder wrapper the payment hangs on.

import { recordParticipants } from "@/lib/booking/participants";
import { appendCreationHistory } from "@/lib/booking/transitions";
import { convertCompletedTrial } from "@/lib/trials/conversion";
import { assertExpertTakesDirectCheckout } from "@/lib/booking/booking-rule-error";
import type { Tx } from "@/lib/prisma";
import type { CheckoutInput } from "@/schemas/checkout";
import { AppointmentsType, Prisma, AppointmentStatus } from "@prisma/client";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import type { SubscriptionCheckoutResult } from "@/lib/payments/checkout/schema";
import {
  assertPlanNotHeldWithSessionsLeft,
  assertSubscriptionDemandRoom,
  resolveSubscriptionPurchase,
} from "@/lib/payments/checkout/subscription-demand";

export async function handleSubscriptionCheckout(
  tx: Tx,
  data: CheckoutInput,
  learnerProfileId: string,
  skipPayment: boolean,
  /** Resolved org context — see handleConsultationCheckout for rationale. */
  organizationId: string | null,
  /** #1499 — see handleConsultationCheckout. */
  cancellationPolicyId: string,
  precomputedSchedulingPeriod?: { startsAt: Date; endsAt: Date } | null,
): Promise<SubscriptionCheckoutResult> {
  const purchase = await resolveSubscriptionPurchase(
    tx,
    data,
    learnerProfileId,
    precomputedSchedulingPeriod,
  );
  // A switch flipped while the order was minted refuses here; the abort tombstones that order.
  assertExpertTakesDirectCheckout("MENTORSHIP", purchase.plan.expertProfile);
  const {
    plan,
    priorSubscription,
    schedulingTimezone,
    startDate,
    endDate,
    terms,
  } = purchase;
  const isSchedulingPeriodRequest = Boolean(
    data.schedulingPeriodStartsAt || data.renewsSubscriptionId,
  );

  // Authoritative: orchestrate pre-checks both before the gateway mint, and
  // these re-checks under the same lock see any sale committed since.
  await assertPlanNotHeldWithSessionsLeft(tx, purchase, learnerProfileId);
  await assertSubscriptionDemandRoom(tx, purchase, learnerProfileId);

  // Create subscription - consultant will allocate slots via Requests tab
  let subscription: Prisma.MentorshipGetPayload<Record<string, never>>;
  try {
    subscription = await tx.mentorship.create({
      data: {
        mentorshipPlanId: plan.id,
        status: AppointmentStatus.PENDING, // Always PENDING until consultant allocates slots
        requestedById: learnerProfileId,
        requestNotes: data.notes,
        bookingSource: "DIRECT_CHECKOUT",
        schedulingPeriodStartsAt: startDate,
        schedulingPeriodEndsAt: endDate,
        // #1076 — caps bucket on the consultant's days, not the column default.
        schedulingTimezone,
        // #1766 — the entitlement, cadence and length are frozen at purchase.
        ...terms,
        ...(priorSubscription
          ? { renewedFromMentorshipId: priorSubscription.id }
          : {}),
      },
    });
  } catch (createErr) {
    // Postgres names the column, which carries the field name renewedFromMentorshipId.
    if (
      isUniqueViolationOn(createErr, "renewedFromMentorshipId") ||
      isUniqueViolationOn(createErr, "renewsSubscriptionId")
    ) {
      throw Object.assign(
        new Error("This subscription has already been renewed."),
        { httpStatus: 409, code: "ALREADY_RENEWED" },
      );
    }
    throw createErr;
  }

  // A no-gateway checkout is paid now; a card checkout converts at capture.
  if (skipPayment) await convertCompletedTrial(tx, subscription.id);

  // FIX Issue #2: Create placeholder appointment for payment linkage
  // This ensures webhook uses NEW FLOW (confirm) not LEGACY FLOW (create duplicate)
  // Makes this handler symmetrical with others - consultant allocates slots later
  const appointment = await tx.appointment.create({
    data: {
      appointmentType: AppointmentsType.MENTORSHIP,
      mentorshipId: subscription.id,
      organizationId,
      // #1499 — the placeholder carries the money, so it must carry the terms too:
      // the sessions allocated later inherit this row's policy, and `cancellation-
      // scope` reads the terms off whichever row the Payment hangs on. The old Json
      // snapshot was never written here, which is why the fallback in that module
      // existed at all.
      cancellationPolicyId,
      // No slots created - consultant allocates later via Requests tab
    },
  });
  // #1319 A9 — the placeholder has no slots yet, but the buyer is a
  // participant of the engagement from the moment they hold it.
  const consulteeUser = await tx.learnerProfile.findUnique({
    where: { id: learnerProfileId },
    select: { userId: true },
  });
  if (consulteeUser) {
    await recordParticipants(
      tx,
      appointment.id,
      [{ userId: consulteeUser.userId, role: "LEARNER" }],
      { organizationId, status: skipPayment ? "CONFIRMED" : "HELD" },
    );
  }
  // #1333 — see handleConsultationCheckout. Placed after the buyer lookup so
  // the opening row carries the same attribution the participant rows do.
  await appendCreationHistory(
    tx,
    "MENTORSHIP",
    subscription.id,
    AppointmentStatus.PENDING,
    {
      appointmentId: appointment.id,
      actorUserId: consulteeUser?.userId ?? null,
      organizationId,
    },
  );

  return {
    appointment,
    mentorship: subscription,
    plan,
    amount: plan.pricePaise,
    isSchedulingPeriodRequest: !!isSchedulingPeriodRequest,
  };
}
