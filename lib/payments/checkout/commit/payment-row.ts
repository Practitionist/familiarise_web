// Writes the checkout's Payment row (or re-mints a buyer's dead seat payment
// in place) and links the participants to it, on the checkout tx.

import { releasePracticeWelcomeDiscount } from "@/lib/referrals/attribution";
import type { Tx } from "@/lib/prisma";
import {
  linkParticipantsToPayment,
  transitionParticipant,
} from "@/lib/booking/participants";
import { syncExtraSeats } from "@/lib/booking/extra-session-seats";
import { PaymentMethod, PaymentStatus } from "@prisma/client";
import { ENABLE_HOST_ORGS } from "@/lib/feature-flags";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import { markEventWaitlistBooked } from "@/lib/booking/event-waitlist";
import { markAppointmentWindowsBooked } from "@/lib/booking/backup-interest";
import { tombstonePriorIntent } from "@/lib/payments/operations/prior-intent-tombstone";
import {
  assertSeatRemintable,
  priorSeatStanding,
  SEAT_CHECKOUT_OPEN_MESSAGE,
  type PriorSeatPayment,
} from "@/lib/payments/checkout/seats";
import type { CheckoutCommitInput } from "@/lib/payments/checkout/commit/types";
import { CONSUMER_TAX_COUNTRY } from "@/lib/payments/tax/tax-engine";
import { checkoutRequestFingerprint } from "@/lib/payments/operations/checkout-replay";

/** The checkout's payment; `rejoined` when a left free seat revived on its earlier payment. */
export type CheckoutPaymentRow = {
  id: string;
  amountPaise: number;
  expiresAt: Date | null;
} & (
  | { rejoined: false }
  /** The reused payment's own stored intent, which the checkout answers with. */
  | { rejoined: true; reusedPaymentIntent: string }
);

export async function writeCheckoutPayment(
  tx: Tx,
  input: CheckoutCommitInput,
  carried: {
    createdAppointment: { id: string } | null | undefined;
    bookedPlan: {
      expertProfileId?: string | null;
      organizationId?: string | null;
    } | null;
    skipPayment: boolean;
    /** The buyer's earlier payment on this event, read by the handler before its revive; null otherwise. */
    priorSeat: PriorSeatPayment | null;
    /** The instant the handler decided the seat sale on; a re-mint's hold starts there too. */
    seatHeldAt?: Date | null;
    /** The event's price as the handler read it under the checkout lock; null for a 1:1 booking. */
    eventPricePaise: number | null;
  },
): Promise<CheckoutPaymentRow> {
  const {
    validatedData,
    userId,
    isMockPayment,
    mintedOrder,
    holdExpiresAt,
    organizationId,
    billingAccountId,
    isOrgLicensedPayment,
    isOrgSponsoredPayment,
    isZeroAmountPayment,
  } = input;
  const {
    amount,
    originalAmount,
    taxAmount,
    discountCodeId,
    learnerBillingStateCode,
    attributionSource,
    attributionReferralId,
    platformFeeBps,
    welcomeDiscountPaise,
    gstRegime,
  } = input.priced;
  const { createdAppointment, bookedPlan, skipPayment, priorSeat } = carried;
  const eventPricePaise = carried.eventPricePaise ?? 0;

  let hostOrganizationId: string | null = null;
  if (ENABLE_HOST_ORGS) {
    const planOwnerOrgId = bookedPlan?.organizationId ?? null;
    if (
      bookedPlan?.expertProfileId &&
      typeof tx.orgMembership?.findFirst === "function"
    ) {
      const ownerMembership = planOwnerOrgId
        ? await tx.orgMembership.findFirst({
            where: {
              expertProfileId: bookedPlan.expertProfileId,
              persona: "EXPERT",
              status: "ACTIVE",
              organizationId: planOwnerOrgId,
              organization: { canHost: true, status: "ACTIVE" },
            },
            select: { organizationId: true },
          })
        : null;
      const hostMembership =
        ownerMembership ??
        (await tx.orgMembership.findFirst({
          where: {
            expertProfileId: bookedPlan.expertProfileId,
            persona: "EXPERT",
            status: "ACTIVE",
            organization: { canHost: true, status: "ACTIVE" },
          },
          orderBy: { createdAt: "asc" },
          select: { organizationId: true },
        }));
      hostOrganizationId = hostMembership?.organizationId ?? null;
    } else {
      hostOrganizationId = planOwnerOrgId;
    }
  }

  // No instrument when the org or a credit pays; the rail is the payment's leg.
  const noInstrument = isOrgSponsoredPayment || isZeroAmountPayment;
  const paymentData = {
    amountPaise: amount,
    originalAmountPaise: originalAmount,
    // The licence invoice books the GST; a licensed booking books none.
    taxAmountPaise: isOrgLicensedPayment ? 0 : taxAmount,
    paymentMethod: noInstrument ? PaymentMethod.NONE : PaymentMethod.CARD,
    paymentIntent: mintedOrder.id,
    clientIdempotencyKey: validatedData.clientIdempotencyKey,
    requestFingerprint: checkoutRequestFingerprint(validatedData),
    paymentGateway: validatedData.paymentGateway,
    paymentStatus: skipPayment
      ? PaymentStatus.SUCCEEDED
      : PaymentStatus.PENDING,
    // Only a development mock order; a NONE-rail sale is real even under Mock Pay.
    isMockPayment: isMockPayment && !noInstrument,
    discountCodeId,
    expiresAt: skipPayment ? null : holdExpiresAt,
    buyerCountry: CONSUMER_TAX_COUNTRY,
    consumerStateCode:
      validatedData.consumerStateCode ?? learnerBillingStateCode ?? null,
    organizationId,
    hostOrganizationId,
    billingAccountId,
    attributionSource,
    attributionReferralId,
    platformFeeBps,
    welcomeDiscountPaise:
      welcomeDiscountPaise > 0 ? welcomeDiscountPaise : null,
    gstRegime,
  };

  if (welcomeDiscountPaise > 0) {
    await releasePracticeWelcomeDiscount(tx, userId);
  }

  // Group events share one appointment, so a re-buy re-mints the buyer's dead row in place.
  const isEventSeat =
    validatedData.appointmentType === "WEBINAR" ||
    validatedData.appointmentType === "CLASS";
  const priorSeatPayment = isEventSeat ? priorSeat : null;
  const eventKind =
    validatedData.appointmentType === "CLASS" ? "CLASS" : "WEBINAR";
  let payment: CheckoutPaymentRow;
  if (
    priorSeatPayment &&
    priorSeatStanding(priorSeatPayment) === "REJOINABLE"
  ) {
    // A left price-free seat keeps its SUCCEEDED ₹0 payment; only an event still free under
    // the lock (no list price, so no credit or discount to settle) may revive it.
    if (
      !isZeroAmountPayment ||
      isOrgSponsoredPayment ||
      input.priced.originalAmount > 0 ||
      eventPricePaise > 0
    ) {
      throw new BookingRuleError(
        "SEAT_REBUY_UNSUPPORTED",
        "You left this event earlier, and a seat you've left can't be bought again yet. Contact support if you'd like to rejoin.",
      );
    }
    payment = {
      id: priorSeatPayment.id,
      amountPaise: priorSeatPayment.amountPaise,
      expiresAt: null,
      rejoined: true,
      reusedPaymentIntent: priorSeatPayment.paymentIntent,
    };
  } else if (priorSeatPayment) {
    assertSeatRemintable(priorSeatPayment, eventKind);
    // The old order's identity, kept apart from the row the CAS is about to rewrite.
    const retiringIntent = { ...priorSeatPayment };
    const reminted = await tx.payment.updateMany({
      where: {
        id: priorSeatPayment.id,
        paymentStatus: {
          in: [PaymentStatus.EXPIRED, PaymentStatus.FAILED],
        },
      },
      data: {
        ...paymentData,
        gatewayPaymentId: null,
        // A new order: dated now, not by the lapsed attempt, which the tombstone keeps. The
        // payment pages, the 7-day orphan retirement and the 48-hour clock read this date.
        createdAt: new Date(),
        // A seat confirmed here is sold now.
        capturedAt: skipPayment ? new Date() : null,
        deletedAt: null,
        description: null,
        receiptUrl: null,
        referralReleasedAt: null,
      },
    });
    if (reminted.count !== 1) {
      throw new BookingRuleError(
        "PAYMENT_ALREADY_EXISTS",
        SEAT_CHECKOUT_OPEN_MESSAGE,
      );
    }
    // A new hold on the seat this order funds: the seat is dated from it, not from the lapsed attempt.
    await tx.appointmentParticipant.updateMany({
      where: { paymentId: priorSeatPayment.id, role: "LEARNER" },
      data: { holdStartedAt: carried.seatHeldAt ?? new Date() },
    });
    await tombstonePriorIntent(
      tx,
      retiringIntent,
      "seat re-bought after the earlier payment lapsed or failed",
    );
    // A re-bought seat is a new sale: its fully reversed utilization re-opens on
    // today's assignment so checkout meters it once more; the id set dedupes replays.
    if (input.programAssignmentId) {
      await tx.bookingUtilization.updateMany({
        where: { paymentId: priorSeatPayment.id, reversedAt: { not: null } },
        data: {
          programAssignmentId: input.programAssignmentId,
          appointmentIds: [],
          reversedAt: null,
          reversalReason: null,
          wasOverage: false,
        },
      });
    }
    payment = {
      id: priorSeatPayment.id,
      amountPaise: amount,
      expiresAt: paymentData.expiresAt,
      rejoined: false,
    };
  } else {
    const created = await tx.payment.create({
      data: {
        ...paymentData,
        userId: userId,
        appointmentId: createdAppointment?.id || null,
      },
      select: { id: true, amountPaise: true, expiresAt: true },
    });
    payment = { ...created, rejoined: false };
  }

  if (
    validatedData.consumerStateCode &&
    validatedData.consumerStateCode !== learnerBillingStateCode
  ) {
    await tx.learnerProfile.updateMany({
      where: { userId },
      data: { billingStateCode: validatedData.consumerStateCode },
    });
  }

  if (createdAppointment) {
    const participantWhere =
      validatedData.appointmentType === "CLASS" && validatedData.eventId
        ? { appointment: { classId: validatedData.eventId }, userId }
        : validatedData.appointmentType === "WEBINAR"
          ? { appointmentId: createdAppointment.id, userId }
          : { appointmentId: createdAppointment.id };
    if (validatedData.appointmentType === "CLASS" && validatedData.eventId) {
      await tx.appointmentParticipant.updateMany({
        where: { ...participantWhere, paymentId: null },
        data: { paymentId: payment.id },
      });
    } else {
      await linkParticipantsToPayment(
        tx,
        createdAppointment.id,
        payment.id,
        validatedData.appointmentType === "WEBINAR" ? userId : undefined,
      );
    }
    if (skipPayment) {
      await transitionParticipant(tx, participantWhere, "CONFIRMED");
      if (isEventSeat) {
        await markEventWaitlistBooked(
          tx,
          createdAppointment.id,
          userId,
          new Date(),
        );
        if (validatedData.appointmentType === "CLASS") {
          await syncExtraSeats(tx, createdAppointment.id);
        }
      } else {
        // No capture follows a booking confirmed here, so its waits close now.
        await markAppointmentWindowsBooked(tx, createdAppointment.id, userId);
      }
    }
  }
  return payment;
}
