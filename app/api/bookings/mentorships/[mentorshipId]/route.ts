import {
  withPlanCurrency,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";
import { readJsonBody } from "@/lib/api/parse";
import * as Sentry from "@sentry/nextjs";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import prisma from "@/lib/prisma";
import { Prisma, AppointmentStatus } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { SETTLED_MENTORSHIP } from "@/lib/booking/approve-request";
import {
  APPROVAL_LOCK_TTL_MS,
  ApprovalLockLostError,
  type ApprovalLock,
  lockMentorshipApproval,
  renewApprovalLock,
  unlockApproval,
} from "@/utils/appointmentlock";
import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import { lockHostTimeInTx } from "@/lib/booking/allocation/host-time-locks";
import { coversSessions, readHeldTimes } from "@/lib/booking/held-times";
import { transitionMentorshipRequest } from "@/lib/booking/transitions";
import { flushBackupInterestNotices } from "@/lib/booking/backup-interest";
import {
  APPROVAL_STATUSES_DETAIL_ONLY,
  approvalLockRefusal,
  heldTimeTaken,
  refuseMalformedEventId,
  NOT_BEING_MOVED,
  assertNotBeingMoved,
  releaseDeclinedRequestHold,
  validateDetailRequestStatusPatch,
  answersAsPlanExpert,
  refuseRequestStranger,
  requestNotFoundResponse,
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
  mentorshipUnpaidError,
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
  prepareMentorshipStarted,
  stageMentorshipStartedTx,
  type MentorshipStartedArgs,
} from "@/lib/booking/mentorship-started";
import { reportSentryError } from "@/lib/observability/report";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import {
  NO_DECLINE,
  prepareDeclineNotice,
  stageDeclineTx,
} from "@/lib/booking/decline-notice";
import { PatchMentorshipStatusSchema } from "@/schemas/mentorships";
import { requireApiAuth, isPrivileged } from "@/lib/auth-helpers";
import { scheduleChatPass } from "@/lib/stream/chat-channel/after-commit";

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
}): MentorshipStartedArgs | null {
  const learner = row.requestedBy?.user;
  if (!learner) return null;
  return {
    mentorshipId: row.id,
    learnerUserId: learner.id,
    learnerName: learner.name,
    planTitle: row.mentorshipPlan?.title || "Mentorship",
    expertName: row.mentorshipPlan?.expertProfile?.user?.name || "Expert",
    organizationId: row.appointment?.organizationId ?? null,
  };
}

/** Renders the started email before the approval opens; null renders it inside instead. */
async function prepareStartedNotice(args: MentorshipStartedArgs | null) {
  if (!args) return null;
  try {
    return await prepareMentorshipStarted(args);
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
  { params }: { params: Promise<{ mentorshipId: string }> },
) {
  // Require authentication
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  try {
    const { mentorshipId } = await params;
    const malformedId = refuseMalformedEventId(mentorshipId);
    if (malformedId) return malformedId;
    const mentorshipData = await prisma.mentorship.findUniqueOrThrow({
      relationLoadStrategy: "join",
      where: { id: mentorshipId },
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
    const isExpert =
      !!mentorshipData.mentorshipPlan?.expertProfile?.id &&
      mentorshipData.mentorshipPlan.expertProfile.id ===
        session.user.expertProfileId;
    const isLearner =
      !!mentorshipData.requestedById &&
      mentorshipData.requestedById === session.user.learnerProfileId;
    if (!isPrivileged(session.user.role) && !isExpert && !isLearner) {
      return await refuseRequestStranger(
        prisma,
        session.user.id,
        { kind: "mentorship", id: mentorshipId },
        "You can only view mentorships you are a participant in",
      );
    }

    const data = isStaffNonParty(session.user.role, isExpert || isLearner)
      ? {
          ...mentorshipData,
          requestedBy: publicRequester(mentorshipData.requestedBy),
        }
      : mentorshipData;
    return NextResponse.json({ data: withPlanCurrency(data) }, { status: 200 });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      return requestNotFoundResponse("mentorship");
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Error fetching mentorship:", error);
    return NextResponse.json(
      { error: "An error occurred while fetching the mentorship" },
      { status: 500 },
    );
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ mentorshipId: string }> },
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
  { params }: { params: Promise<{ mentorshipId: string }> },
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
    const patchResult = PatchMentorshipStatusSchema.safeParse(body);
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
    const { mentorshipId } = await params;
    const malformedId = refuseMalformedEventId(mentorshipId);
    if (malformedId) return malformedId;

    // First fetch the mentorship to validate it exists and get all necessary data
    // join-loading: allow write-path read (POST/PATCH/DELETE); joining it is a separate, named decision
    const existingMentorship = await prisma.mentorship.findUnique({
      where: { id: mentorshipId },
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

    if (!existingMentorship) {
      return requestNotFoundResponse("mentorship");
    }

    // Check authorization: must be a participant or privileged
    const isExpert = await answersAsPlanExpert(
      prisma,
      existingMentorship.mentorshipPlan,
      session.user.expertProfileId,
    );
    const isLearner =
      !!existingMentorship.requestedById &&
      existingMentorship.requestedById === session.user.learnerProfileId;
    if (!isPrivileged(session.user.role) && !isExpert && !isLearner) {
      return await refuseRequestStranger(
        prisma,
        session.user.id,
        { kind: "mentorship", id: mentorshipId },
        "You can only modify mentorships you are a participant in",
      );
    }

    // An operator who is not a party answers requests only through the staff door.
    const doorRefusal = platformCancelDoorRefusal(request, {
      privileged: isPrivileged(session.user.role),
      party: isExpert || isLearner,
    });
    if (doorRefusal) return doorRefusal;

    if (!existingMentorship.mentorshipPlan?.expertProfile?.user?.id) {
      return NextResponse.json(
        { error: "Invalid mentorship: missing expert information" },
        { status: 400 },
      );
    }

    if (!existingMentorship.requestedBy?.user?.id) {
      return NextResponse.json(
        { error: "Invalid mentorship: missing requestedBy information" },
        { status: 400 },
      );
    }

    if (
      APPROVAL_STATUSES_DETAIL_ONLY.has(status) &&
      existingMentorship.mentorshipPlan.expertProfile.user.id ===
        existingMentorship.requestedBy.user.id &&
      !isPrivileged(session.user.role)
    ) {
      return NextResponse.json(
        { error: "You cannot approve your own request", code: "SELF_APPROVAL" },
        { status: 403 },
      );
    }

    const patchError = validateDetailRequestStatusPatch(
      status,
      isExpert,
      isPrivileged(session.user.role),
      false,
    );
    if (patchError) return patchError;

    const actor = isExpert ? "EXPERT" : "PLATFORM";
    // The decline notice commits with the decline, so its read and render run before it opens.
    const preparedDecline =
      status === AppointmentStatus.REJECTED
        ? await prepareDeclineNotice({
            kind: "mentorship",
            requestId: mentorshipId,
            actor,
          })
        : null;
    // The started notice commits with the approval, so its render runs before it opens too.
    const preparedStarted =
      status === AppointmentStatus.APPROVED
        ? await prepareStartedNotice(startedArgs(existingMentorship))
        : null;

    // LAYER 1: Distributed lock (only for APPROVED status changes)
    let lock: ApprovalLock | null = null;
    if (status === AppointmentStatus.APPROVED) {
      try {
        lock = await lockMentorshipApproval(mentorshipId, APPROVAL_LOCK_TTL_MS); // must outlive the 30 s tx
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
        const held =
          status === AppointmentStatus.APPROVED
            ? await readHeldTimes({ mentorshipId })
            : null;
        return prisma.$transaction(
          async (tx) => {
            // A lapsed hold may be booked over, so an approval takes its time before it reads anything.
            await lockHostTimeInTx(
              tx,
              held?.experts ?? [],
              heldTimeTaken,
              held?.learners,
            );
            // Fetch current state inside transaction
            const currentMentorship = await tx.mentorship.findUnique({
              where: { id: mentorshipId },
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

            if (!currentMentorship) {
              throw new Error("Mentorship not found");
            }
            const holding = currentMentorship.appointment?.occurrences.filter(
              (o) => o.isTentative && !isDeadOccurrence(o),
            );
            if (held && !coversSessions(held, holding ?? [])) {
              throw heldTimeTaken();
            }

            // IDEMPOTENCY: Check if already in target state or processing
            if (status === AppointmentStatus.APPROVED) {
              if (currentMentorship.status === AppointmentStatus.APPROVED) {
                return {
                  data: currentMentorship,
                  message: "Already approved",
                  duplicate: true,
                };
              }
            }

            if (status === AppointmentStatus.APPROVED) {
              await assertUnpaidApprovalVerified(
                tx,
                "mentorship",
                mentorshipId,
              );
            }
            // A decline, like an approval, waits for the buyer's own live
            // checkout to finish or lapse.
            if (status === AppointmentStatus.REJECTED) {
              await assertNoLiveCheckoutHold(tx, "mentorship", mentorshipId);
            }
            await assertNotBeingMoved(
              tx,
              { mentorshipId },
              status === AppointmentStatus.REJECTED ? "decline" : "approve",
            );
            // #836 — allowed-from guard rides the WHERE; the idempotency
            // pre-checks above are only friendly error text. updateMany
            // returns no row, so re-read for the heavy include.
            await transitionMentorshipRequest(tx, {
              where: { id: mentorshipId, ...NOT_BEING_MOVED },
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
                    { mentorshipId },
                    session.user.id,
                  )
                : null;
            // The refund a paid rejection owes and the buyer's notice commit with the rejection.
            const { rejectionPlan, declineNotice } =
              status === AppointmentStatus.REJECTED
                ? await stageDeclineTx(tx, {
                    kind: "mentorship",
                    requestId: mentorshipId,
                    actor,
                    prepared: preparedDecline,
                  })
                : NO_DECLINE;
            const mentorship = await tx.mentorship.findUniqueOrThrow({
              where: { id: mentorshipId },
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
              await assertNoLiveCheckoutHold(tx, "mentorship", mentorshipId);
              const settled = await tx.mentorship.count({
                where: { id: mentorshipId, ...SETTLED_MENTORSHIP },
              });
              if (settled === 0) {
                throw mentorshipUnpaidError();
              }
              // Confirm existing tentative sessions. RESCHEDULED rows keep their
              // ORIGINAL startsAt; flipping them re-confirms the time the
              // learner asked to leave.
              if (mentorship.appointment) {
                await assertHeldTimesStillFree(tx, mentorship.appointment.id);
                await tx.appointmentOccurrence.updateMany({
                  where: {
                    appointmentId: mentorship.appointment.id,
                    deletedAt: null,
                    completionStatus: "SCHEDULED",
                  },
                  data: { isTentative: false },
                });
              }
              // Staged only on the plan's first approval; a required render failure rolls it back.
              const startedNotice = await stageMentorshipStartedTx(
                tx,
                startedArgs(mentorship),
                preparedStarted,
              );
              return {
                data: mentorship,
                duplicate: false,
                holdNotices,
                rejectionPlan,
                declineNotice,
                startedNotice,
              };
            }

            return {
              data: mentorship,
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
      // expert is declining a booking the buyer has already paid; REJECTED
      // is terminal and the cancel route refuses it, so this is the only exit.
      // Runs after the transition commits — the allowed-from guard on that
      // transition is what makes it at-most-once.
      let rejectionRefund: Awaited<ReturnType<typeof refundRejectedRequest>> =
        null;
      if (!result.duplicate && status === AppointmentStatus.REJECTED) {
        rejectionRefund = await refundRejectedRequest({
          kind: "mentorship",
          requestId: mentorshipId,
          initiatedByUserId: session.user.id,
          actor,
          plan: ("rejectionPlan" in result && result.rejectionPlan) || null,
        });
      }

      // The approval's history row marked the pair's chat; this is the best-effort first pass.
      if (!result.duplicate && status === AppointmentStatus.APPROVED) {
        const approved = await prisma.appointment.findUnique({
          where: { mentorshipId },
          select: { id: true },
        });
        if (approved) await scheduleChatPass("APPOINTMENT", approved.id);
      }

      // Named fields only: the result also carries the staged bells and rendered emails.
      return NextResponse.json(
        withAmountCurrency({
          data: withPlanCurrency(result.data),
          duplicate: result.duplicate,
          refund: rejectionRefund,
        }),
      );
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
      "Error updating mentorship:",
      error instanceof Error ? error.message : "Unknown error",
    );
    return NextResponse.json(
      { error: "An error occurred while updating mentorship" },
      { status: 500 },
    );
  }
}
