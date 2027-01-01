// The only place checkout opens its booking transaction.

import prisma, { type Tx } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { lockHostTimeInTx } from "@/lib/booking/allocation/host-time-locks";
import { SlotTakenError } from "@/lib/booking/booking-rule-error";
import { assertFundingSourceHeld } from "@/lib/enterprise/funding-switch";
import { assertNoDisputePause } from "@/lib/payments/wallet-dispute";
import { assertAccountTakesBookingsInTx } from "@/lib/booking/account-closing";
import { assertPlanExpertStandsInTx } from "@/lib/booking/expert-standing";
import { resolveCheckoutCancellationPolicyId } from "@/lib/payments/operations/cancellation-policy-store";
import { seatPayerOrganizationId } from "@/lib/data/org-sponsored-seats";
import { findSelfHoldAppointmentIds } from "@/lib/payments/checkout/self-hold";
import {
  assertLearnerHasNoOverlappingSession,
  learnerOverlapError,
} from "@/lib/payments/checkout/occupancy-validate";
import { seatSessionsToClear } from "@/lib/payments/checkout/seat-sessions";
import { handleClassCheckout } from "@/lib/payments/checkout/handlers/class";
import { handleWebinarCheckout } from "@/lib/payments/checkout/handlers/webinar";
import type { PlanRoom } from "@/schemas/plan-feasibility";
import { handleMentorshipCheckout } from "@/lib/payments/checkout/handlers/mentorship";
import { handleConsultationCheckout } from "@/lib/payments/checkout/handlers/consultation";
import {
  assertWithinInvoiceCreditLimit,
  readCreditLimitPaise,
  readInvoiceExposurePaise,
} from "@/lib/payments/checkout/org-funding";
import { recordCheckoutUtilization } from "@/lib/payments/checkout/commit/org-utilization";
import { recordSynchronousEarnings } from "@/lib/payments/checkout/commit/ledger";
import { settleCheckoutLegs } from "@/lib/payments/checkout/commit/payment-legs";
import { writeCheckoutPayment } from "@/lib/payments/checkout/commit/payment-row";
import type { CheckoutCommitInput } from "@/lib/payments/checkout/commit/types";
import type { PriorSeatPayment } from "@/lib/payments/checkout/seats";
import { markChatDirty } from "@/lib/stream/chat-channel/dirty-mark";
import {
  readSeatJoin,
  stageOneToOneNoticeTx,
  stageSeatNoticeTx,
} from "@/lib/payments/checkout/booked-notice";
import { stageCreditsApplied } from "@/lib/referrals/referral-notify";
import {
  assertTimeForCommit,
  commitTxOptions,
} from "@/lib/payments/checkout/request-deadline";

/**
 * The booking transaction: Serializable, retried on P2034, with the slot grant
 * renewed at the top of every attempt. Each attempt ends by the request
 * deadline. Nothing non-idempotent runs inside it.
 */
export async function commitCheckout(input: CheckoutCommitInput) {
  const {
    validatedData,
    userId,
    isMockPayment,
    renewOrAbort,
    deadline,
    hostTimeEntries,
    learnerTimes,
    perAttemptTtl,
    organizationId,
    billingAccountId,
    fundingSource,
    isOrgInvoicedPayment,
    isOrgSponsoredPayment,
    isZeroAmountPayment,
    preparedSeatNotice,
    paidBy,
  } = input;
  const {
    amount,
    learnerProfileId,
    classSessionsQuoted,
    mentorshipSchedulingPeriod,
  } = input.priced;

  let attempts = 0;
  return withSerializableRetry(async () => {
    await renewOrAbort(perAttemptTtl);
    const attempt = attempts++;
    const limits = commitTxOptions(deadline, attempt);
    return prisma.$transaction(
      async (tx) => {
        // An attempt whose connection arrived past the deadline writes nothing.
        assertTimeForCommit(deadline);
        // The database arbitrates the held times before any row is read or locked.
        await lockHostTimeInTx(
          tx,
          hostTimeEntries,
          (held) =>
            held.learnerUserId ? learnerOverlapError() : new SlotTakenError(),
          learnerTimes,
        );
        await assertAccountTakesBookingsInTx(tx, userId);
        // Every attempt re-reads the expert's standing with the write: a reject
        // after the locked re-read refuses here, and the minted order is retired.
        await assertPlanExpertStandsInTx(
          tx,
          validatedData.appointmentType,
          validatedData.planId,
        );
        // A change of how the organisation pays waits for this booking, or refuses it here.
        if (isOrgSponsoredPayment && fundingSource) {
          await assertFundingSourceHeld(tx, {
            billingAccountId,
            fundingSource,
          });
          if (organizationId) await assertNoDisputePause(tx, organizationId);
        }
        // Read before this booking's own accrual joins the set, so of two at once Serializable aborts one, and its
        // retry sees the other's. A change of the limit waits for this booking, or this booking reads it.
        const creditLimitPaise =
          isOrgInvoicedPayment && organizationId
            ? await readCreditLimitPaise(tx, organizationId)
            : null;
        const invoiceCredit =
          creditLimitPaise !== null && organizationId
            ? {
                limitPaise: creditLimitPaise,
                exposurePaise: await readInvoiceExposurePaise(
                  tx,
                  organizationId,
                ),
              }
            : null;

        let createdAppointment;
        let sold: { room: PlanRoom; free: boolean } | null = null;
        // Engagement count for enterprise cap (issue #710). One
        // engagement = one Appointment row = one calendar occurrence.
        //   - CONSULTATION/WEBINAR: 1 (single Appointment created here)
        //   - CLASS: N (count of appointments the learner enrolled in,
        //     all known at checkout because expert pre-allocated)
        //   - MENTORSHIP: null → SKIP recordBookingUtilization at
        //     checkout. Slots are allocated lazily by the expert;
        //     debits land in createAppointments (lib/booking/allocation/commit),
        //     1 per allocation batch.
        let engagementsForCap: number | null = null;
        let classEngagementIds: string[] = [];
        let bookedPlan: {
          expertProfileId?: string | null;
          organizationId?: string | null;
        } | null = null;
        let priorSeat: PriorSeatPayment | null = null;
        let seatHeldAt: Date | null = null;
        let eventPricePaise: number | null = null;

        const skipPayment =
          isMockPayment || isZeroAmountPayment || isOrgSponsoredPayment;

        const cancellationPolicyId = await resolveCheckoutCancellationPolicyId(
          tx,
          {
            organizationId: isOrgSponsoredPayment ? organizationId : null,
          },
        );

        // A PERSONAL-rail booking is paid by the member's own card, so
        // Appointment.organizationId stays null (keeps the booking on the
        // buyer's personal dashboard rather than vanishing from personal
        // scope while Payment.organizationId retains the reporting tag).
        const appointmentOrganizationId =
          fundingSource === "PERSONAL" ? null : organizationId;

        // A direct-slot 1:1 (consultation or mentorship) re-checks the
        // buyer's calendar inside the commit that writes the hold.
        const assertBuyerSlotFree = async (seatClash?: {
          accepted: boolean;
        }) => {
          if (!validatedData.startsAt || !validatedData.endsAt) return;
          await assertLearnerHasNoOverlappingSession(
            tx,
            {
              userId,
              windows: [
                {
                  startsAt: validatedData.startsAt,
                  endsAt: validatedData.endsAt,
                },
              ],
              selfHoldAppointmentIds: await findSelfHoldAppointmentIds(tx, {
                buyerUserId: userId,
                appointmentType: validatedData.appointmentType,
                planId: validatedData.planId,
                paymentGateway: validatedData.paymentGateway,
                organizationId,
                slotStart: new Date(validatedData.startsAt),
                slotEnd: new Date(validatedData.endsAt),
                now: new Date(),
              }),
            },
            seatClash,
          );
        };

        // Create appointment based on type (with isTentative flag)
        switch (validatedData.appointmentType) {
          case "CONSULTATION": {
            await assertBuyerSlotFree({
              accepted: validatedData.acceptSeatClash === true,
            });
            const consultationResult = await handleConsultationCheckout(
              tx,
              validatedData,
              learnerProfileId,
              userId,
              skipPayment,
              appointmentOrganizationId,
              cancellationPolicyId,
              organizationId,
            );
            createdAppointment = consultationResult.appointment;
            bookedPlan = consultationResult.plan;
            engagementsForCap = 1;
            break;
          }

          case "MENTORSHIP": {
            await assertBuyerSlotFree();
            const mentorshipResult = await handleMentorshipCheckout(
              tx,
              validatedData,
              learnerProfileId,
              skipPayment,
              appointmentOrganizationId,
              cancellationPolicyId,
              mentorshipSchedulingPeriod,
            );
            createdAppointment = mentorshipResult.appointment;
            bookedPlan = mentorshipResult.plan;
            sold = {
              room: mentorshipResult.room,
              free: mentorshipResult.amount === 0,
            };
            break;
          }

          case "WEBINAR": {
            const webinarResult = await handleWebinarCheckout(
              tx,
              validatedData,
              userId,
              skipPayment,
              seatPayerOrganizationId(organizationId, isOrgSponsoredPayment),
            );
            await assertLearnerHasNoOverlappingSession(tx, {
              userId,
              windows: seatSessionsToClear(
                webinarResult.appointment?.occurrences ?? [],
                webinarResult.heldAt ?? new Date(),
              ),
              selfHoldAppointmentIds: webinarResult.appointment
                ? [webinarResult.appointment.id]
                : [],
            });
            createdAppointment = webinarResult.appointment;
            bookedPlan = webinarResult.plan;
            priorSeat = webinarResult.priorSeat;
            seatHeldAt = webinarResult.heldAt;
            eventPricePaise = webinarResult.amount;
            engagementsForCap = 1;
            break;
          }

          case "CLASS": {
            const classResult = await handleClassCheckout(
              tx,
              validatedData,
              userId,
              skipPayment,
              classSessionsQuoted,
              seatPayerOrganizationId(organizationId, isOrgSponsoredPayment),
            );
            await assertLearnerHasNoOverlappingSession(tx, {
              userId,
              windows: seatSessionsToClear(
                classResult.appointment?.occurrences ?? [],
                classResult.heldAt,
              ),
              selfHoldAppointmentIds: classResult.appointment
                ? [classResult.appointment.id]
                : [],
            });
            createdAppointment = classResult.appointment || null;
            bookedPlan = classResult.plan;
            priorSeat = classResult.priorSeat;
            seatHeldAt = classResult.heldAt;
            eventPricePaise = classResult.amount;
            engagementsForCap = classResult.engagementsConsumed;
            classEngagementIds = classResult.engagementIds;
            break;
          }

          default:
            throw new Error(
              `Unsupported appointment type: ${validatedData.appointmentType}`,
            );
        }

        const seatType = validatedData.appointmentType;
        const confirmedSeat =
          skipPayment &&
          createdAppointment &&
          (seatType === "WEBINAR" || seatType === "CLASS")
            ? {
                appointmentId: createdAppointment.id,
                appointmentType: seatType,
              }
            : null;
        // A seat confirmed here never sees a capture, so its booked notice is keyed on the join this commit wrote.
        const stageConfirmedSeatNotice = async (payer: string | null) => {
          if (!confirmedSeat) return null;
          const join = await readSeatJoin(
            tx,
            confirmedSeat.appointmentId,
            userId,
          );
          return join
            ? stageSeatNoticeTx(tx, {
                ...confirmedSeat,
                userId,
                join,
                prepared: preparedSeatNotice,
                paidBy: payer,
              })
            : null;
        };
        // The chat of a booking this commit wrote; a free seat or consultation writes no capture.
        const markChat = () =>
          createdAppointment
            ? markChatDirty(tx, [
                { scope: "APPOINTMENT", scopeId: createdAppointment.id },
              ])
            : Promise.resolve();
        const payment = await writeCheckoutPayment(tx, input, {
          createdAppointment,
          bookedPlan,
          skipPayment,
          priorSeat,
          seatHeldAt,
          eventPricePaise,
        });
        // A rejoined free seat revived on its earlier payment, whose legs and earnings already exist.
        if (payment.rejoined) {
          await markChat();
          return {
            appointmentId: createdAppointment?.id,
            paymentId: payment.id,
            reusedPaymentIntent: payment.reusedPaymentIntent,
            bookedNotice: await stageConfirmedSeatNotice(paidBy),
            holdExpiresAt: payment.expiresAt,
            creditsApplied: 0,
            creditNotices: {},
            capNearBell: null,
            overageBell: null,
          };
        }
        const { capNearBell, overageBell } = await recordCheckoutUtilization(
          tx,
          input,
          {
            createdAppointment,
            payment,
            engagementsForCap,
            classEngagementIds,
          },
        );
        if (invoiceCredit) {
          await assertOwnPartFits(tx, payment.id, {
            pricePaise: amount,
            ...invoiceCredit,
          });
        }
        const { actualCreditsApplied, creditsRemainingAfter } =
          await settleCheckoutLegs(tx, input, {
            payment,
          });
        await recordSynchronousEarnings(tx, input, { payment, skipPayment });
        // A learner who owes the part over the programme's limit is told so by the
        // overage notice, so the booked one never says there is nothing to pay.
        const noticePaidBy = overageBell ? null : paidBy;
        // Every notice is staged after the commit's last refusal.
        const seatNotice = await stageConfirmedSeatNotice(noticePaidBy);
        // A consultation or mentorship confirmed here never sees a capture.
        const oneToOneType = validatedData.appointmentType;
        const oneToOneNotice =
          skipPayment &&
          createdAppointment &&
          (oneToOneType === "CONSULTATION" || oneToOneType === "MENTORSHIP")
            ? await stageOneToOneNoticeTx(tx, {
                appointmentId: createdAppointment.id,
                appointmentType: oneToOneType,
                userId,
                buyerName: input.priced.buyerName,
                paymentId: payment.id,
                paidBy: noticePaidBy,
                sold,
              })
            : null;
        // A gateway payment's notice waits for its capture; these rails never see one.
        const creditNotices =
          skipPayment && actualCreditsApplied > 0
            ? await stageCreditsApplied(tx, {
                userId,
                paymentId: payment.id,
                creditsUsedPaise: actualCreditsApplied,
                remainingPaise: creditsRemainingAfter ?? 0,
                appointmentType: validatedData.appointmentType,
              })
            : {};
        await markChat();

        return {
          appointmentId: createdAppointment?.id,
          paymentId: payment.id,
          reusedPaymentIntent: null as string | null,
          bookedNotice: seatNotice ?? oneToOneNotice,
          holdExpiresAt: payment.expiresAt,
          creditsApplied: actualCreditsApplied,
          creditNotices,
          capNearBell,
          overageBell,
        };
      },
      {
        ...limits,
        // H6 FIX: Use Serializable isolation for booking transactions to prevent
        // phantom reads on capacity-limited events (webinars, classes). The
        // distributed lock serializes per-event, but Serializable adds DB-level
        // safety for edge cases like lock expiry under high load.
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    );
  });
}

/** Within the credit limit: what is still the organisation's once the member's part is off, without the fee of a session past the programme's limit. */
async function assertOwnPartFits(
  tx: Tx,
  paymentId: string,
  credit: { pricePaise: number; exposurePaise: number; limitPaise: number },
): Promise<void> {
  const { amountPaise } = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { amountPaise: true },
  });
  assertWithinInvoiceCreditLimit(
    credit.exposurePaise,
    Math.min(credit.pricePaise, amountPaise),
    credit.limitPaise,
  );
}
