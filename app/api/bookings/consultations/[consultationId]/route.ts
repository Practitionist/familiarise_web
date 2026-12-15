import { withPlanCurrency } from "@/lib/payments/settlement-currency";
import { readJsonBody } from "@/lib/api/parse";
import * as Sentry from "@sentry/nextjs";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import { assertNoLiveCheckoutHold } from "@/lib/booking/request-cohort";
import { assertUnpaidApprovalFits } from "@/lib/booking/lead-time";
import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import { bookingRuleResponse } from "@/lib/booking/booking-rule-response";
import {
  assertHeldTimesStillFree,
  HELD_TIME_TAKEN,
} from "@/lib/booking/approve-recheck";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import prisma, { type Tx } from "@/lib/prisma";
import { PaymentStatus, Prisma, AppointmentStatus } from "@prisma/client";
import { z } from "zod";
import { NextRequest, NextResponse } from "next/server";
import {
  approvalMintConflict,
  mintApprovalPaymentAfterCommit,
} from "@/lib/booking/approve-request";
import {
  APPROVAL_LOCK_TTL_MS,
  ApprovalLockLostError,
  type ApprovalLock,
  lockConsultationApproval,
  renewApprovalLock,
  unlockApproval,
} from "@/utils/appointmentlock";
import { transitionConsultationRequest } from "@/lib/booking/transitions";
import { assertUnpaidApprovalVerified } from "@/lib/booking/approval-verification";
import { agreedConsultationPricePaise } from "@/lib/booking/sold-terms";
import { flushBackupInterestNotices } from "@/lib/booking/backup-interest";
import {
  APPROVAL_STATUSES_DETAIL_ONLY,
  approvalLockRefusal,
  refuseMalformedEventId,
  NOT_BEING_MOVED,
  assertNotBeingMoved,
  releaseDeclinedRequestHold,
  validateDetailRequestStatusPatch,
} from "@/lib/booking/request-route-guards";
import {
  HOST_PROFILE_SELECT,
  PARTY_PROFILE_SELECT,
  PARTY_USER_SELECT,
  isStaffNonParty,
  publicRequester,
} from "@/lib/booking/list-selects";
import { applyRateLimit, eventMutationLimiter } from "@/lib/rate-limit";
import {
  refundRejectedRequest,
  stampRejectionRefundOwed,
} from "@/lib/booking/rejection-refund";
import {
  prepareDeclineNotice,
  stageDeclineNotice,
} from "@/lib/booking/decline-notice";
import {
  prepareApprovedRequestNotice,
  stageApprovedRequestNoticeTx,
} from "@/lib/payments/checkout/booked-notice";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { platformCancelDoorRefusal } from "@/lib/booking/platform-cancel";
import {
  requireApiAuth,
  isPrivileged,
  forbiddenResponse,
} from "@/lib/auth-helpers";
import { createDirectMessageChannel } from "@/actions/stream/chat/channel.action";
import { streamLogger } from "@/lib/stream-logger";
import { bookingOrgId } from "@/lib/stream-utils";
import { reportSentryError } from "@/lib/observability/report";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ consultationId: string }> },
) {
  try {
    // Require authentication
    const authResult = await requireApiAuth();
    if (authResult.error) return authResult.error;
    const { session } = authResult;

    const { consultationId } = await params;
    const malformedId = refuseMalformedEventId(consultationId);
    if (malformedId) return malformedId;
    const consultationData = await prisma.consultation.findUniqueOrThrow({
      relationLoadStrategy: "join",
      where: { id: consultationId },
      include: {
        consultationPlan: {
          include: {
            expertProfile: HOST_PROFILE_SELECT,
          },
        },
        requestedBy: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                image: true,
              },
            },
          },
        },
        appointment: {
          include: {
            occurrences: true,
          },
        },
      },
    });

    // Check authorization: must be a participant or privileged
    const consultantProfileId =
      consultationData.consultationPlan?.expertProfile?.id;
    const learnerProfileId = consultationData.requestedBy?.id;
    const isConsultant =
      !!consultantProfileId &&
      consultantProfileId === session.user.expertProfileId;
    const isConsultee =
      !!learnerProfileId && learnerProfileId === session.user.learnerProfileId;
    const isParticipant = isConsultant || isConsultee;

    if (!isPrivileged(session.user.role) && !isParticipant) {
      return forbiddenResponse(
        "You can only view consultations you are a participant in",
      );
    }

    const data = isStaffNonParty(session.user.role, isParticipant)
      ? {
          ...consultationData,
          requestedBy: publicRequester(consultationData.requestedBy),
        }
      : consultationData;
    return NextResponse.json({ data: withPlanCurrency(data) }, { status: 200 });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      return NextResponse.json(
        { error: "Consultation not found" },
        { status: 404 },
      );
    }
    console.error("Error fetching consultation:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    return NextResponse.json(
      { error: "An error occurred while fetching the consultation" },
      { status: 500 },
    );
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ consultationId: string }> },
) {
  try {
    // Require authentication
    const authResult = await requireApiAuth();
    if (authResult.error) return authResult.error;

    // Doctrine rule 2 — nothing is deleted. This route used to run a raw
    // `prisma.consultation.delete`, whose cascades reach the Appointment and
    // from there every Payment pointing at it (Payment.appointment onDelete:
    // Cascade) — hard-destroying financial rows. Bookings are soft-cancelled
    // through the cancel API, which also routes any refund through the front
    // door (lib/payments/operations/booking-refund.ts).
    void params;
    return NextResponse.json(
      {
        error:
          "Deleting bookings is not supported. Cancel via " +
          "POST /api/appointments/{appointmentId}/cancel, which soft-cancels " +
          "and refunds through the booking front door.",
        code: "DELETE_NOT_SUPPORTED",
      },
      { status: 405 },
    );
  } catch (error) {
    console.error("Error deleting consultation:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    return NextResponse.json(
      { error: "An error occurred while deleting the consultation" },
      { status: 500 },
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ consultationId: string }> },
) {
  try {
    // Require authentication
    const authResult = await requireApiAuth();
    if (authResult.error) return authResult.error;
    const { session } = authResult;

    // #831 — the list PATCH had a limiter; the heavier detail PATCH did not.
    const rl = await applyRateLimit(eventMutationLimiter, session.user.id);
    if (rl) return rl;

    const read = await readJsonBody(request);
    if (read.error) return read.error;
    const body = read.body;
    const { consultationId } = await params;
    const malformedId = refuseMalformedEventId(consultationId);
    if (malformedId) return malformedId;

    const consultationPatchSchema = z.object({
      status: z.nativeEnum(AppointmentStatus),
    });

    const parseResult = consultationPatchSchema.safeParse(body);
    if (!parseResult.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: parseResult.error.format() },
        { status: 400 },
      );
    }

    const { status } = parseResult.data;

    // First fetch the consultation to validate it exists and get all necessary data
    // join-loading: allow write-path read (POST/PATCH/DELETE); joining it is a separate, named decision
    const existingConsultation = await prisma.consultation.findUnique({
      where: { id: consultationId },
      include: {
        consultationPlan: {
          include: {
            expertProfile: PARTY_PROFILE_SELECT,
          },
        },
        requestedBy: {
          include: {
            user: PARTY_USER_SELECT,
          },
        },
      },
    });

    if (!existingConsultation) {
      return NextResponse.json(
        { error: "Consultation not found" },
        { status: 404 },
      );
    }

    if (!existingConsultation.consultationPlan?.expertProfile?.user?.id) {
      return NextResponse.json(
        { error: "Invalid consultation: missing consultant information" },
        { status: 400 },
      );
    }

    if (!existingConsultation.requestedBy?.user?.id) {
      return NextResponse.json(
        { error: "Invalid consultation: missing requestedBy information" },
        { status: 400 },
      );
    }

    // Check authorization: must be a participant or privileged
    const isConsultant =
      !!existingConsultation.consultationPlan?.expertProfile?.id &&
      existingConsultation.consultationPlan.expertProfile.id ===
        session.user.expertProfileId;
    const isConsultee =
      !!existingConsultation.requestedById &&
      existingConsultation.requestedById === session.user.learnerProfileId;
    const isParticipant = isConsultant || isConsultee;

    if (!isPrivileged(session.user.role) && !isParticipant) {
      return forbiddenResponse(
        "You can only update consultations you are a participant in",
      );
    }

    // An operator who is not a party answers requests only through the staff door.
    const doorRefusal = platformCancelDoorRefusal(request, {
      privileged: isPrivileged(session.user.role),
      party: isParticipant,
    });
    if (doorRefusal) return doorRefusal;

    if (
      APPROVAL_STATUSES_DETAIL_ONLY.has(status) &&
      existingConsultation.consultationPlan.expertProfile.user.id ===
        existingConsultation.requestedBy.user.id &&
      !isPrivileged(session.user.role)
    ) {
      return NextResponse.json(
        { error: "You cannot approve your own request", code: "SELF_APPROVAL" },
        { status: 403 },
      );
    }

    const patchError = validateDetailRequestStatusPatch(
      status,
      isConsultant,
      isPrivileged(session.user.role),
      false,
    );
    if (patchError) return patchError;

    // LAYER 1: Distributed lock (only for APPROVED status changes)
    const actor = isConsultant ? "EXPERT" : "PLATFORM";
    // Notices commit with the decision, so their reads and renders run before it opens.
    const preparedDecline =
      status === AppointmentStatus.REJECTED
        ? await prepareDeclineNotice({
            kind: "consultation",
            requestId: consultationId,
            actor,
          })
        : null;
    const preparedApproval =
      status === AppointmentStatus.APPROVED &&
      agreedConsultationPricePaise(existingConsultation) === 0
        ? await prepareApprovedRequestNotice(consultationId)
        : null;

    let lock: ApprovalLock | null = null;
    if (status === AppointmentStatus.APPROVED) {
      try {
        lock = await lockConsultationApproval(
          consultationId,
          APPROVAL_LOCK_TTL_MS,
        ); // #1319 — must outlive the 30 s tx
      } catch (error) {
        return approvalLockRefusal(error);
      }
    }

    try {
      // LAYER 2: Serializable transaction with idempotency checks
      const result = await withSerializableRetry(async () => {
        // #1319 — re-grant the approval lock for this attempt; the retry loop
        // outlived the fixed grant.
        await renewApprovalLock(lock);
        return prisma.$transaction(
          async (tx) => {
            // Fetch current state inside transaction
            const currentConsultation = await tx.consultation.findUnique({
              where: { id: consultationId },
              include: {
                consultationPlan: {
                  include: {
                    expertProfile: PARTY_PROFILE_SELECT,
                  },
                },
                requestedBy: {
                  include: {
                    user: PARTY_USER_SELECT,
                  },
                },
                appointment: {
                  include: {
                    occurrences: true,
                  },
                },
              },
            });

            if (!currentConsultation) {
              throw new Error("Consultation not found");
            }

            // IDEMPOTENCY: Check if already in target state or processing
            if (status === AppointmentStatus.APPROVED) {
              if (
                currentConsultation.status ===
                AppointmentStatus.APPROVED_PENDING_PAYMENT
              ) {
                // Already processing, return existing state
                return {
                  data: currentConsultation,
                  message: "Approval already in progress",
                  duplicate: true,
                };
              }

              if (currentConsultation.status === AppointmentStatus.APPROVED) {
                return {
                  data: currentConsultation,
                  message: "Already approved",
                  duplicate: true,
                };
              }
            }

            if (status === AppointmentStatus.APPROVED) {
              await assertUnpaidApprovalVerified(
                tx,
                "consultation",
                consultationId,
              );
              // The buyer's own checkout is not a request to answer yet.
              await assertNoLiveCheckoutHold(
                tx,
                "consultation",
                consultationId,
              );
              await assertNotBeingMoved(tx, { consultationId }, "approve");
              const funding = await checkConsultationPayment(
                tx,
                consultationId,
              );

              if (funding !== "UNPAID") {
                await transitionConsultationRequest(tx, {
                  where: { id: consultationId, ...NOT_BEING_MOVED },
                  to: AppointmentStatus.APPROVED,
                });
                const consultation = await tx.consultation.findUniqueOrThrow({
                  where: { id: consultationId },
                  include: {
                    consultationPlan: {
                      include: {
                        expertProfile: PARTY_PROFILE_SELECT,
                      },
                    },
                    requestedBy: {
                      include: {
                        user: PARTY_USER_SELECT,
                      },
                    },
                    appointment: {
                      include: {
                        occurrences: true,
                      },
                    },
                  },
                });
                // Payment already exists - check if tentative appointment exists
                if (consultation.appointment) {
                  await assertHeldTimesStillFree(
                    tx,
                    consultation.appointment.id,
                  );
                  // Confirm existing tentative appointment. RESCHEDULED rows are
                  // excluded (#1169 PR 2): they keep their ORIGINAL startsAt, so
                  // flipping them re-confirms exactly the time the consultee
                  // asked to move away from.
                  await tx.appointmentOccurrence.updateMany({
                    where: {
                      appointmentId: consultation.appointment.id,
                      deletedAt: null,
                      completionStatus: "SCHEDULED",
                    },
                    data: { isTentative: false },
                  });
                } else {
                  // Paid but no appointment row: the capture webhook that
                  // creates the appointment has not landed (or died mid-flight).
                  // The old fallback fabricated a confirmed slot at now+1h on
                  // the GLOBAL client — no availability check, no lock, no
                  // consultantProfileId, and it survived this transaction's
                  // rollback (#1169 PR 2 / CORE-3). Refuse instead: the
                  // reconcile-orphaned-confirmations sweep (#830) settles this
                  // exact state, after which approval succeeds normally.
                  throw new PaidWithoutAppointmentError(consultation.id);
                }
                // No capture or checkout follows a free approval, so it confirms the booking.
                const approvalNotice =
                  funding === "FREE" && consultation.requestedBy
                    ? await stageApprovedRequestNoticeTx(tx, {
                        consultationId,
                        appointmentId: consultation.appointment.id,
                        booker: {
                          userId: consultation.requestedBy.userId,
                          user: { name: consultation.requestedBy.user.name },
                        },
                        prepared: preparedApproval,
                      })
                    : null;
                return { data: consultation, duplicate: false, approvalNotice };
              } else {
                // No payment — record the approval now; the pay-link is minted
                // AFTER commit (#1169 PR 2). Transition directly to
                // APPROVED_PENDING_PAYMENT so BookingStatusHistory is not
                // polluted with a transient APPROVED row. The client must be
                // able to pay before the session, checked before the write.
                const firstSession = await tx.appointmentOccurrence.findFirst({
                  where: {
                    appointment: { consultationId },
                    ...liveOccurrenceWhere,
                  },
                  orderBy: { startsAt: "asc" },
                  select: { startsAt: true },
                });
                assertUnpaidApprovalFits(firstSession?.startsAt);
                // An unanswered request stops holding its time by the clock
                // while it is still PENDING, and this approval makes it hold
                // that time again: only while nobody else has taken it.
                if (currentConsultation.appointment) {
                  await assertHeldTimesStillFree(
                    tx,
                    currentConsultation.appointment.id,
                  );
                }
                await transitionConsultationRequest(tx, {
                  where: { id: consultationId, ...NOT_BEING_MOVED },
                  to: AppointmentStatus.APPROVED_PENDING_PAYMENT,
                });
                const updatedConsultation =
                  await tx.consultation.findUniqueOrThrow({
                    where: { id: consultationId },
                    include: {
                      consultationPlan: {
                        include: {
                          expertProfile: PARTY_PROFILE_SELECT,
                        },
                      },
                      requestedBy: {
                        include: {
                          user: PARTY_USER_SELECT,
                        },
                      },
                      appointment: {
                        include: {
                          occurrences: true,
                        },
                      },
                    },
                  });

                return {
                  data: updatedConsultation,
                  message: "Consultation approved. Payment link sent to user.",
                  requiresPayment: true,
                  needsPaymentLink: true,
                  duplicate: false,
                };
              }
            }

            // A decline, like an approval, waits for the buyer's own live
            // checkout to finish or lapse.
            if (status === AppointmentStatus.REJECTED) {
              await assertNoLiveCheckoutHold(
                tx,
                "consultation",
                consultationId,
              );
              await assertNotBeingMoved(tx, { consultationId }, "decline");
            }
            // #836 — allowed-from guard rides the WHERE; the idempotency
            // pre-checks above are only friendly error text. updateMany
            // returns no row, so re-read for the heavy include.
            await transitionConsultationRequest(tx, {
              where: { id: consultationId, ...NOT_BEING_MOVED },
              to: status,
              data:
                status === AppointmentStatus.REJECTED
                  ? { pendingPaymentUrl: null }
                  : undefined,
            });
            // #1778 — a decline frees the held times: tell anyone waiting and release holds.
            const holdNotices =
              status === AppointmentStatus.REJECTED
                ? await releaseDeclinedRequestHold(
                    tx,
                    { consultationId },
                    session.user.id,
                  )
                : null;
            // The refund a paid rejection owes commits with the rejection.
            const rejectionPlan =
              status === AppointmentStatus.REJECTED
                ? await stampRejectionRefundOwed(tx, {
                    kind: "consultation",
                    requestId: consultationId,
                    actor,
                  })
                : null;
            const declineNotice =
              status === AppointmentStatus.REJECTED
                ? await stageDeclineNotice(tx, {
                    kind: "consultation",
                    requestId: consultationId,
                    actor,
                    plan: rejectionPlan,
                    prepared: preparedDecline,
                  })
                : null;
            const consultation = await tx.consultation.findUniqueOrThrow({
              where: { id: consultationId },
              include: {
                consultationPlan: {
                  include: {
                    expertProfile: PARTY_PROFILE_SELECT,
                  },
                },
                requestedBy: {
                  include: {
                    user: PARTY_USER_SELECT,
                  },
                },
                appointment: {
                  include: {
                    occurrences: true,
                  },
                },
              },
            });

            return {
              data: consultation,
              duplicate: false,
              holdNotices,
              rejectionPlan,
              declineNotice,
            };
          },
          {
            isolationLevel: Prisma.TransactionIsolationLevel.Serializable, // LAYER 2: Highest isolation
            maxWait: 10000, // 10 seconds
            timeout: 30000, // 30 seconds
          },
        );
      });
      await flushBackupInterestNotices(
        "holdNotices" in result ? result.holdNotices : null,
      );
      const decisionNotice =
        ("declineNotice" in result && result.declineNotice) ||
        ("approvalNotice" in result && result.approvalNotice) ||
        null;
      if (decisionNotice) {
        await flushNotificationsAfter(decisionNotice, "consultations.decision");
      }

      // If duplicate, return early — EXCEPT an APPROVED_PENDING_PAYMENT whose
      // pay-link mint previously failed (#1169 PR 2): fall through so a
      // re-approval restores the link instead of parroting
      // "already in progress" forever.
      const needsLinkRetry =
        result.duplicate &&
        result.data.status === AppointmentStatus.APPROVED_PENDING_PAYMENT &&
        !result.data.pendingPaymentUrl;
      if (result.duplicate && !needsLinkRetry) {
        return NextResponse.json({
          data: withPlanCurrency(result.data),
          message: result.message,
        });
      }

      // #1004 — a rejected request that was already paid for has to give the
      // money back. Direct checkout captures BEFORE the request exists, so the
      // consultant is declining a booking the buyer has already paid; REJECTED
      // is terminal and the cancel route refuses it, so this is the only exit.
      // Runs after the transition commits — the allowed-from guard on that
      // transition is what makes it at-most-once.
      const rejectionRefund =
        status === AppointmentStatus.REJECTED
          ? await refundRejectedRequest({
              kind: "consultation",
              requestId: consultationId,
              initiatedByUserId: session.user.id,
              actor,
              plan: ("rejectionPlan" in result && result.rejectionPlan) || null,
            })
          : null;

      // #1169 PR 2 — mint the pay-link AFTER the transaction commits (a
      // gateway round-trip inside the Serializable tx pinned a connection and
      // left a live link on rollback). #1775 B-9 — the block is the shared
      // post-commit mint every approval writer calls: it reuses a live
      // PENDING intent on a retry (#1181), CASes the link onto the row,
      // tombstones an orphaned order and mails only a live link.
      let mintedLink: {
        paymentUrl: string;
        paymentAmount?: number;
        paymentCurrency?: string;
      } | null = null;
      if (
        ("needsPaymentLink" in result && result.needsPaymentLink) ||
        needsLinkRetry
      ) {
        const mint = await mintApprovalPaymentAfterCommit({
          kind: "consultation",
          id: consultationId,
        });
        // A lapsed approval is not a retryable mint failure (#1319 review):
        // the dead intent's request has already been swept.
        if (mint.status === "lapsed") {
          return NextResponse.json(
            {
              data: withPlanCurrency(result.data),
              error: mint.message,
              requiresPayment: true,
              paymentUrl: null,
            },
            { status: 409 },
          );
        }
        // #1780 R-4 — a conflict is a 409 with its code, never a 502.
        const conflict =
          mint.status === "mint_failed"
            ? approvalMintConflict(mint.error)
            : null;
        if (conflict) {
          return NextResponse.json(
            {
              data: withPlanCurrency(result.data),
              error: conflict.message,
              code: conflict.code,
            },
            { status: 409 },
          );
        }
        // The 502 invites a retry; the retry reuses the same PENDING payment.
        if (mint.status === "mint_failed") {
          return NextResponse.json(
            {
              data: withPlanCurrency(result.data),
              error:
                "The approval was recorded, but generating the payment link failed. Approve again to retry generating the link.",
              requiresPayment: true,
              paymentUrl: null,
            },
            { status: 502 },
          );
        }
        if (mint.status === "minted") {
          mintedLink = {
            paymentUrl: mint.paymentUrl,
            paymentAmount: mint.paymentAmount,
            paymentCurrency: mint.paymentCurrency,
          };
        } else if (mint.status === "already_live") {
          mintedLink = { paymentUrl: mint.paymentUrl };
        }
      }

      // --- Stream channel creation (fire-and-forget, only on approval) ---
      if (!result.duplicate && status === AppointmentStatus.APPROVED) {
        try {
          const consultationData = result.data;
          const consultantUserId =
            consultationData.consultationPlan?.expertProfile?.userId;
          const consulteeUserId = consultationData.requestedBy?.userId;

          if (consultantUserId && consulteeUserId) {
            // #1134 P0-7 — no more `consultation-<id>` channel: the reconcile
            // pass never expected it yet treated its prefix as managed, so it
            // was deleted on the buyer's next dashboard load. #1134 P0-8 — the
            // org must be threaded so the DM lands on the key the reconciler
            // expects — via the one shared resolver, so it cannot drift.
            const dmOrgId = bookingOrgId(consultationData);
            await createDirectMessageChannel(
              consultantUserId,
              consulteeUserId,
              dmOrgId,
            );
            streamLogger.info(
              "Stream DM channel ensured on consultation approval",
              { consultationId, organizationId: dmOrgId },
            );
          }
        } catch (channelError) {
          // The subscription twin reports this and the payment-success handler
          // pages on it: a failure here leaves the buyer with no chat at all,
          // and a log line alone means nobody finds out.
          reportSentryError(channelError, {
            subsystem: "stream",
            op: "consultationApproval.createChannels",
            extra: { consultationId },
          });
          streamLogger.error(
            "Auto-channel creation failed on consultation approval",
            channelError,
            { consultationId },
          );
        }
      }

      // Return success response
      return NextResponse.json({
        ...result,
        data: withPlanCurrency(result.data),
        ...mintedLink,
        refund: rejectionRefund,
      });
    } catch (error) {
      if (!isTypedRefusal(error)) {
        console.error(
          "Transaction error:",
          error instanceof Error ? error.message : "Unknown error",
        );
        Sentry.captureException(
          error instanceof Error ? error : new Error(String(error)),
          { tags: { subsystem: "bookings" } },
        );
      }
      throw error;
    } finally {
      // LAYER 1: Always release lock
      if (lock) {
        await unlockApproval(lock);
      }
    }
  } catch (error) {
    if (error instanceof ApprovalLockLostError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    if (error instanceof IllegalTransitionError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    if (error instanceof PaidWithoutAppointmentError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (error instanceof BookingRuleError) return bookingRuleResponse(error);
    // The exclusion constraint backstopping the held-time re-check.
    if (isExclusionViolation(error)) {
      return NextResponse.json(
        { error: HELD_TIME_TAKEN, code: "SCHEDULE_CONFLICT" },
        { status: 409 },
      );
    }
    console.error(
      "Error updating consultation:",
      error instanceof Error ? error.message : "Unknown error",
    );
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    return NextResponse.json(
      { error: "An error occurred while updating consultation" },
      { status: 500 },
    );
  }
}

/** The refusals the PATCH catch answers as 409s; they are outcomes, not faults to capture. */
function isTypedRefusal(error: unknown): boolean {
  return (
    error instanceof ApprovalLockLostError ||
    error instanceof IllegalTransitionError ||
    error instanceof PaidWithoutAppointmentError ||
    error instanceof BookingRuleError ||
    isExclusionViolation(error)
  );
}

// #1169 PR 2 — thrown inside the approval transaction so the APPROVED
// transition rolls back; mapped to a 409 that names the reconciliation path.
class PaidWithoutAppointmentError extends Error {
  constructor(readonly consultationId: string) {
    super(
      "This consultation is paid but its appointment has not been created yet (the payment confirmation is still being processed). The reconciliation sweep completes it within minutes — approve again after that.",
    );
    this.name = "PaidWithoutAppointmentError";
  }
}

/**
 * Does this consultation carry money that has actually landed?
 *
 * SUCCEEDED and nothing else. The old predicate was
 * `in: [SUCCEEDED, PENDING]`, which let a pay-link order nobody has paid count
 * as a payment: approval then took the settled branch, CONFIRMED the occurrence
 * (`isTentative: false`) and returned without minting anything, leaving wrapper
 * APPROVED + a confirmed slot + a PENDING/EXPIRED Payment and no pay link. No
 * sweep can reap that shape — every cohort needs a tentative occurrence or an
 * APPROVED_PENDING_PAYMENT/PENDING request — so the consultant-minute was
 * blocked by the GiST exclusion forever, with a buyer who never paid holding a
 * confirmed slot.
 *
 * A PENDING order is a hold, not a payment, so it now falls through to the
 * unpaid arm below: the request lands in APPROVED_PENDING_PAYMENT, the hold
 * stays tentative, and the pay-link mint runs. This is the same predicate
 * `SETTLED_CONSULTATION` gives the subscription twin, which reads it as a CAS
 * WHERE rather than a read.
 *
 * Uses transaction client to maintain serializable isolation
 */
async function checkConsultationPayment(
  tx: Tx,
  consultationId: string,
): Promise<"PAID" | "FREE" | "UNPAID"> {
  const consultation = await tx.consultation.findUnique({
    where: { id: consultationId },
    include: {
      consultationPlan: {
        select: { pricePaise: true },
      },
      appointment: {
        include: {
          payments: {
            where: {
              paymentStatus: PaymentStatus.SUCCEEDED,
            },
          },
        },
      },
    },
  });

  if (
    consultation &&
    agreedConsultationPricePaise(consultation) === 0 &&
    Boolean(consultation.appointment)
  ) {
    return "FREE";
  }

  return (consultation?.appointment?.payments?.length ?? 0) > 0
    ? "PAID"
    : "UNPAID";
}

// (removed) createAppointmentForConsultation — #1169 PR 2 / CORE-3.
// It fabricated a confirmed slot at now+1h with no availability check, no
// lock, no consultantProfileId, using the GLOBAL client from inside the
// Serializable approval transaction (the row survived rollback). The paid-
// without-appointment state it papered over is settled by
// scripts/payments/reconcile-orphaned-confirmations.ts (#830); the approval
// route now refuses with PaidWithoutAppointmentError instead.
