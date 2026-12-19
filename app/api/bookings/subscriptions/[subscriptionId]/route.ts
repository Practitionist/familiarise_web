import { withPlanCurrency } from "@/lib/payments/settlement-currency";
import { readJsonBody } from "@/lib/api/parse";
import * as Sentry from "@sentry/nextjs";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import prisma from "@/lib/prisma";
import { Prisma, AppointmentStatus } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { SETTLED_SUBSCRIPTION } from "@/lib/booking/approve-request";
import {
  APPROVAL_LOCK_TTL_MS,
  ApprovalLockLostError,
  type ApprovalLock,
  lockSubscriptionApproval,
  renewApprovalLock,
  unlockApproval,
} from "@/utils/appointmentlock";
import { transitionSubscriptionRequest } from "@/lib/booking/transitions";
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
import { refundRejectedRequest } from "@/lib/booking/rejection-refund";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { platformCancelDoorRefusal } from "@/lib/booking/platform-cancel";
import {
  BookingRuleError,
  subscriptionUnpaidError,
} from "@/lib/booking/booking-rule-error";
import { assertNoLiveCheckoutHold } from "@/lib/booking/request-cohort";
import { bookingRuleResponse } from "@/lib/booking/booking-rule-response";
import { assertUnpaidApprovalVerified } from "@/lib/booking/approval-verification";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import {
  assertHeldTimesStillFree,
  HELD_TIME_TAKEN,
} from "@/lib/booking/approve-recheck";
import {
  prepareSubscriptionStarted,
  stageSubscriptionStartedTx,
  type SubscriptionStartedArgs,
} from "@/lib/booking/subscription-started";
import { reportSentryError } from "@/lib/observability/report";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import {
  NO_DECLINE,
  prepareDeclineNotice,
  stageDeclineTx,
} from "@/lib/booking/decline-notice";
import { PatchSubscriptionStatusSchema } from "@/schemas/subscriptions";
import {
  requireApiAuth,
  isPrivileged,
  forbiddenResponse,
} from "@/lib/auth-helpers";
import { createDirectMessageChannel } from "@/actions/stream/chat/channel.action";
import { streamLogger } from "@/lib/stream-logger";
import { bookingOrgId } from "@/lib/stream-utils";

type Party = { id: string; name: string | null };

/** The started notice's fields, read alike before the approval and inside it. */
function startedArgs(row: {
  id: string;
  mentorshipPlan: {
    title: string;
    expertProfile: { user: Party | null } | null;
  } | null;
  requestedBy: { user: Party | null } | null;
  appointment: { organizationId: string | null } | null;
}): SubscriptionStartedArgs | null {
  const learner = row.requestedBy?.user;
  if (!learner) return null;
  return {
    mentorshipId: row.id,
    learnerUserId: learner.id,
    learnerName: learner.name,
    planTitle: row.mentorshipPlan?.title || "Subscription",
    consultantName:
      row.mentorshipPlan?.expertProfile?.user?.name || "Consultant",
    organizationId: row.appointment?.organizationId ?? null,
  };
}

/** Renders the started email before the approval opens; null renders it inside instead. */
async function prepareStartedNotice(args: SubscriptionStartedArgs | null) {
  if (!args) return null;
  try {
    return await prepareSubscriptionStarted(args);
  } catch (error) {
    reportSentryError(error, {
      subsystem: "bookings",
      op: "subscriptions.started.prepare",
      level: "warning",
    });
    return null;
  }
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ subscriptionId: string }> },
) {
  // Require authentication
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  try {
    const { subscriptionId } = await params;
    const malformedId = refuseMalformedEventId(subscriptionId);
    if (malformedId) return malformedId;
    const subscriptionData = await prisma.mentorship.findUniqueOrThrow({
      relationLoadStrategy: "join",
      where: { id: subscriptionId },
      include: {
        mentorshipPlan: {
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
    const isConsultant =
      !!subscriptionData.mentorshipPlan?.expertProfile?.id &&
      subscriptionData.mentorshipPlan.expertProfile.id ===
        session.user.expertProfileId;
    const isConsultee =
      !!subscriptionData.requestedById &&
      subscriptionData.requestedById === session.user.learnerProfileId;
    if (!isPrivileged(session.user.role) && !isConsultant && !isConsultee) {
      return forbiddenResponse(
        "You can only view subscriptions you are a participant in",
      );
    }

    const data = isStaffNonParty(session.user.role, isConsultant || isConsultee)
      ? {
          ...subscriptionData,
          requestedBy: publicRequester(subscriptionData.requestedBy),
        }
      : subscriptionData;
    return NextResponse.json({ data: withPlanCurrency(data) }, { status: 200 });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      return NextResponse.json(
        { error: "Subscription not found" },
        { status: 404 },
      );
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Error fetching subscription:", error);
    return NextResponse.json(
      { error: "An error occurred while fetching the subscription" },
      { status: 500 },
    );
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ subscriptionId: string }> },
) {
  // Require authentication
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;

  // Doctrine rule 2 — nothing is deleted. This ADMIN-only route used to run a
  // raw `prisma.subscription.delete`, whose cascades reach every Appointment
  // of the plan and from there the Payments pointing at those appointments
  // (Payment.appointment onDelete: Cascade) — or FK-fail on
  // Refund.payment onDelete: Restrict, surfacing as a 500. Bookings are
  // soft-cancelled through the cancel API, which routes refunds through the
  // booking front door.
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
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ subscriptionId: string }> },
) {
  // Require authentication
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  // #831 — the list PATCH had a limiter; the heavier detail PATCH did not.
  const rl = await applyRateLimit(eventMutationLimiter, session.user.id);
  if (rl) return rl;

  try {
    const read = await readJsonBody(request);
    if (read.error) return read.error;
    const body = read.body;
    const patchResult = PatchSubscriptionStatusSchema.safeParse(body);
    if (!patchResult.success) {
      return NextResponse.json(
        {
          error: "Validation failed",
          code: "VALIDATION_FAILED",
          details: patchResult.error.issues,
        },
        { status: 400 },
      );
    }
    const { status } = patchResult.data;
    const { subscriptionId } = await params;
    const malformedId = refuseMalformedEventId(subscriptionId);
    if (malformedId) return malformedId;

    // First fetch the subscription to validate it exists and get all necessary data
    // join-loading: allow write-path read (POST/PATCH/DELETE); joining it is a separate, named decision
    const existingSubscription = await prisma.mentorship.findUnique({
      where: { id: subscriptionId },
      include: {
        mentorshipPlan: {
          include: {
            expertProfile: PARTY_PROFILE_SELECT,
          },
        },
        requestedBy: {
          include: {
            user: PARTY_USER_SELECT,
          },
        },
        appointment: { select: { organizationId: true } },
      },
    });

    if (!existingSubscription) {
      return NextResponse.json(
        { error: "Subscription not found" },
        { status: 404 },
      );
    }

    // Check authorization: must be a participant or privileged
    const isConsultant =
      !!existingSubscription.mentorshipPlan?.expertProfile?.id &&
      existingSubscription.mentorshipPlan.expertProfile.id ===
        session.user.expertProfileId;
    const isConsultee =
      !!existingSubscription.requestedById &&
      existingSubscription.requestedById === session.user.learnerProfileId;
    if (!isPrivileged(session.user.role) && !isConsultant && !isConsultee) {
      return forbiddenResponse(
        "You can only modify subscriptions you are a participant in",
      );
    }

    // An operator who is not a party answers requests only through the staff door.
    const doorRefusal = platformCancelDoorRefusal(request, {
      privileged: isPrivileged(session.user.role),
      party: isConsultant || isConsultee,
    });
    if (doorRefusal) return doorRefusal;

    if (!existingSubscription.mentorshipPlan?.expertProfile?.user?.id) {
      return NextResponse.json(
        { error: "Invalid subscription: missing consultant information" },
        { status: 400 },
      );
    }

    if (!existingSubscription.requestedBy?.user?.id) {
      return NextResponse.json(
        { error: "Invalid subscription: missing requestedBy information" },
        { status: 400 },
      );
    }

    if (
      APPROVAL_STATUSES_DETAIL_ONLY.has(status) &&
      existingSubscription.mentorshipPlan.expertProfile.user.id ===
        existingSubscription.requestedBy.user.id &&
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

    const actor = isConsultant ? "EXPERT" : "PLATFORM";
    // The decline notice commits with the decline, so its read and render run before it opens.
    const preparedDecline =
      status === AppointmentStatus.REJECTED
        ? await prepareDeclineNotice({
            kind: "subscription",
            requestId: subscriptionId,
            actor,
          })
        : null;
    // The started notice commits with the approval, so its render runs before it opens too.
    const preparedStarted =
      status === AppointmentStatus.APPROVED
        ? await prepareStartedNotice(startedArgs(existingSubscription))
        : null;

    // LAYER 1: Distributed lock (only for APPROVED status changes)
    let lock: ApprovalLock | null = null;
    if (status === AppointmentStatus.APPROVED) {
      try {
        lock = await lockSubscriptionApproval(
          subscriptionId,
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
            const currentSubscription = await tx.mentorship.findUnique({
              where: { id: subscriptionId },
              include: {
                mentorshipPlan: {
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

            if (!currentSubscription) {
              throw new Error("Subscription not found");
            }

            // IDEMPOTENCY: Check if already in target state or processing
            if (status === AppointmentStatus.APPROVED) {
              if (currentSubscription.status === AppointmentStatus.APPROVED) {
                return {
                  data: currentSubscription,
                  message: "Already approved",
                  duplicate: true,
                };
              }
            }

            if (status === AppointmentStatus.APPROVED) {
              await assertUnpaidApprovalVerified(
                tx,
                "subscription",
                subscriptionId,
              );
            }
            // A decline, like an approval, waits for the buyer's own live
            // checkout to finish or lapse.
            if (status === AppointmentStatus.REJECTED) {
              await assertNoLiveCheckoutHold(
                tx,
                "subscription",
                subscriptionId,
              );
            }
            await assertNotBeingMoved(
              tx,
              { mentorshipId: subscriptionId },
              status === AppointmentStatus.REJECTED ? "decline" : "approve",
            );
            // #836 — allowed-from guard rides the WHERE; the idempotency
            // pre-checks above are only friendly error text. updateMany
            // returns no row, so re-read for the heavy include.
            await transitionSubscriptionRequest(tx, {
              where: { id: subscriptionId, ...NOT_BEING_MOVED },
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
                    { mentorshipId: subscriptionId },
                    session.user.id,
                  )
                : null;
            // The refund a paid rejection owes and the buyer's notice commit with the rejection.
            const { rejectionPlan, declineNotice } =
              status === AppointmentStatus.REJECTED
                ? await stageDeclineTx(tx, {
                    kind: "subscription",
                    requestId: subscriptionId,
                    actor,
                    prepared: preparedDecline,
                  })
                : NO_DECLINE;
            const subscription = await tx.mentorship.findUniqueOrThrow({
              where: { id: subscriptionId },
              include: {
                mentorshipPlan: {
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

            // #1775 C-1 — a plan is paid at purchase: approval needs a settled
            // payment, and the throw rolls the APPROVED write above back.
            if (status === AppointmentStatus.APPROVED) {
              await assertNoLiveCheckoutHold(
                tx,
                "subscription",
                subscriptionId,
              );
              const settled = await tx.mentorship.count({
                where: { id: subscriptionId, ...SETTLED_SUBSCRIPTION },
              });
              if (settled === 0) {
                throw subscriptionUnpaidError();
              }
              // Confirm existing tentative sessions. RESCHEDULED rows keep their
              // ORIGINAL startsAt; flipping them re-confirms the time the
              // consultee asked to leave (#1169 PR 2).
              if (subscription.appointment) {
                await assertHeldTimesStillFree(tx, subscription.appointment.id);
                await tx.appointmentOccurrence.updateMany({
                  where: {
                    appointmentId: subscription.appointment.id,
                    deletedAt: null,
                    completionStatus: "SCHEDULED",
                  },
                  data: { isTentative: false },
                });
              }
              // Staged only on the plan's first approval; a required render failure rolls it back.
              const args = startedArgs(subscription);
              const startedNotice = args
                ? await stageSubscriptionStartedTx(tx, args, preparedStarted)
                : null;
              return {
                data: subscription,
                duplicate: false,
                holdNotices,
                rejectionPlan,
                declineNotice,
                startedNotice,
              };
            }

            return {
              data: subscription,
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
      if ("declineNotice" in result && result.declineNotice) {
        await flushNotificationsAfter(
          result.declineNotice,
          "subscriptions.declined",
        );
      }
      if ("startedNotice" in result && result.startedNotice) {
        await flushNotificationsAfter(
          result.startedNotice,
          "subscriptions.started",
        );
      }

      if (result.duplicate) {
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
      let rejectionRefund: Awaited<ReturnType<typeof refundRejectedRequest>> =
        null;
      if (!result.duplicate && status === AppointmentStatus.REJECTED) {
        rejectionRefund = await refundRejectedRequest({
          kind: "subscription",
          requestId: subscriptionId,
          initiatedByUserId: session.user.id,
          actor,
          plan: ("rejectionPlan" in result && result.rejectionPlan) || null,
        });
      }

      // --- Stream channel creation (fire-and-forget, after transaction) ---
      if (
        !result.duplicate &&
        status === AppointmentStatus.APPROVED &&
        "data" in result &&
        result.data
      ) {
        try {
          const subData = result.data;
          const consultantUid = subData.mentorshipPlan?.expertProfile?.user?.id;
          const consulteeUid = subData.requestedBy?.user?.id;

          if (consultantUid && consulteeUid) {
            // #1134 P0-7 / P0-8 — see the consultation twin. No
            // `subscription-<id>` channel (the reconciler deleted it on the next
            // load), and the org is threaded so the DM key matches what
            // getDmPairsForUser expects.
            // #1554 — a subscription is one appointment, so the org tag is a
            // single column and `bookingOrgId` reads the same row the creator did.
            const dmOrgId = bookingOrgId(subData);
            await createDirectMessageChannel(
              consultantUid,
              consulteeUid,
              dmOrgId,
            );
            streamLogger.info(
              "Stream DM channel ensured on subscription approval",
              { mentorshipId: subData.id, organizationId: dmOrgId },
            );
          }
        } catch (channelError) {
          Sentry.captureException(
            channelError instanceof Error
              ? channelError
              : new Error(String(channelError)),
            { tags: { subsystem: "bookings" } },
          );
          streamLogger.error(
            "Auto-channel creation failed on subscription approval",
            channelError,
            { mentorshipId: subscriptionId },
          );
        }
      }

      // Return success response (exclude emailData from response)
      return NextResponse.json({
        ...result,
        data: withPlanCurrency(result.data),
        refund: rejectionRefund,
      });
    } catch (error) {
      // A rule refusal is the outer catch's 409, not a fault to capture.
      if (!(error instanceof BookingRuleError)) {
        Sentry.captureException(
          error instanceof Error ? error : new Error(String(error)),
          { tags: { subsystem: "bookings" } },
        );
      }
      console.error(
        "Transaction error:",
        error instanceof Error ? error.message : "Unknown error",
      );
      throw error;
    } finally {
      // LAYER 1: Always release lock
      if (lock) {
        await unlockApproval(lock);
      }
    }
  } catch (error) {
    if (error instanceof BookingRuleError) return bookingRuleResponse(error);
    // The exclusion constraint backstopping the held-time re-check.
    if (isExclusionViolation(error)) {
      return NextResponse.json(
        { error: HELD_TIME_TAKEN, code: "SCHEDULE_CONFLICT" },
        { status: 409 },
      );
    }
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
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error(
      "Error updating subscription:",
      error instanceof Error ? error.message : "Unknown error",
    );
    return NextResponse.json(
      { error: "An error occurred while updating subscription" },
      { status: 500 },
    );
  }
}
