import {
  bookingListFailure,
  REQUEST_WITH_BUYER_AND_APPOINTMENT,
  openEventMutation,
  pageMeta,
} from "@/lib/api/bookings/list-route";
import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";
import {
  APPOINTMENT_LIST_SELECT,
  withListPaymentCurrency,
  PARTY_PROFILE_SELECT,
  PROFILE_WITH_USER_SELECT,
} from "@/lib/booking/list-selects";
import { Prisma, AppointmentStatus } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import {
  withPlanCurrency,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";
import { UpdateMentorshipStatusSchema } from "@/schemas/mentorships";
import {
  requireApiAuth,
  isPrivileged,
  forbiddenResponse,
} from "@/lib/auth-helpers";
import { transitionMentorshipRequest } from "@/lib/booking/transitions";
import {
  soldSessionMinutes,
  soldSessionsPerWeek,
} from "@/lib/booking/entitlement";
import { requestListOrderBy } from "@/lib/booking/list-query";
import { flushBackupInterestNotices } from "@/lib/booking/backup-interest";
import {
  parseRequestListQueryOrRespond,
  NOT_BEING_MOVED,
  assertNotBeingMoved,
  releaseDeclinedRequestHold,
  validateListRequestStatusPatch,
  answersAsPlanExpert,
  refuseRequestStranger,
  requestNotFoundResponse,
} from "@/lib/booking/request-route-guards";
import {
  NO_DECLINE,
  prepareDeclineNotice,
  stageDeclineTx,
} from "@/lib/booking/decline-notice";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { refundRejectedRequest } from "@/lib/booking/rejection-refund";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { platformCancelDoorRefusal } from "@/lib/booking/platform-cancel";
import { bookingListOrgFilter } from "@/lib/api/scope/caller-scope";
import { assertNoLiveCheckoutHold } from "@/lib/booking/request-cohort";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";

export async function GET(request: NextRequest) {
  // Require authentication
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  const { searchParams } = new URL(request.url);
  const expertProfileId = searchParams.get("expertProfileId");
  const learnerProfileId = searchParams.get("learnerProfileId");
  // #1704 — validated, clamped paging; a bad value is a 400, not a 500.
  const listQuery = parseRequestListQueryOrRespond(searchParams);
  if (listQuery.response) return listQuery.response;
  const { page, limit, status, sortOrder } = listQuery.query;

  try {
    const whereClause: Prisma.MentorshipWhereInput = {};

    // Authorization: filter by ownership for non-privileged users.
    // #org-appts — profile ids are carried independently of the singular
    // platform role. An explicit ?expert/learnerProfileId= narrows to THAT
    // side — validated against the session so a caller can only request their
    // OWN profile. With no filter, union whichever profiles the session carries,
    // so a dual-profile user sees both sides; a single-identity user matches one
    // arm. Nested under AND so it composes with the orgScope filter below.
    if (!isPrivileged(session.user.role)) {
      const ownershipArms: Prisma.MentorshipWhereInput[] = [];
      if (expertProfileId) {
        if (expertProfileId !== session.user.expertProfileId) {
          return forbiddenResponse("Access denied");
        }
        ownershipArms.push({
          mentorshipPlan: { expertProfileId },
        });
      }
      if (learnerProfileId) {
        if (learnerProfileId !== session.user.learnerProfileId) {
          return forbiddenResponse("Access denied");
        }
        ownershipArms.push({ requestedById: learnerProfileId });
      }
      if (ownershipArms.length === 0) {
        // No explicit side → union whichever profiles the session carries.
        if (session.user.expertProfileId) {
          ownershipArms.push({
            mentorshipPlan: {
              expertProfileId: session.user.expertProfileId,
            },
          });
        }
        if (session.user.learnerProfileId) {
          ownershipArms.push({
            requestedById: session.user.learnerProfileId,
          });
        }
      }
      if (ownershipArms.length === 0) {
        // No profile of either kind - deny access.
        return forbiddenResponse("Access denied");
      }
      whereClause.AND = [{ OR: ownershipArms }];
    } else {
      // Privileged users can filter by any profile
      if (expertProfileId) {
        whereClause.mentorshipPlan = {
          expertProfileId,
        };
      }

      if (learnerProfileId) {
        whereClause.requestedById = learnerProfileId;
      }
    }

    if (status) {
      whereClause.status = status;
    }

    // Personal-vs-org scope filter (same mechanism as /api/scheduling/appointments:
    // the denormalized Appointment.organizationId, here through the
    // mentorship's wrapper). An ABSENT param now
    // means PERSONAL/B2C (matching resolveOrgScope's default), NOT the old
    // union: the personal dashboards dropped the org switcher and must stay B2C.
    // A mentorship whose wrapper carries no org stamp — including one with
    // no wrapper yet — is personal.
    const orgFilter = await bookingListOrgFilter({
      rawOrgScope: searchParams.get("orgScope"),
      user: session.user,
    });
    if (!orgFilter.ok) return orgFilter.response;
    Object.assign(whereClause, orgFilter.where);

    // #997 Phase 0 — narrow SELECTs replace the old include tree. The deep
    // includes joined expertProfile.domain/subDomains/tags (M2M) and a
    // per-slot user M2M that no list consumer reads, and over-shared user
    // PII (email/role/phone) against the #946 allowlist direction. Field
    // superset verified across RequestSchedulingTab, the Mini tab,
    // and useEvents consumers.
    const [mentorships, total] = await Promise.all([
      prisma.mentorship.findMany({
        relationLoadStrategy: "join",
        where: whereClause,
        select: {
          id: true,
          status: true,
          requestedAt: true,
          bookingSource: true,
          // What the learner actually said. The Requests table had a wide
          // empty column and no way to see it, so the expert allocated
          // times without ever reading the one thing explaining the request.
          requestNotes: true,
          schedulingPeriodStartsAt: true,
          schedulingPeriodEndsAt: true,
          schedulingTimezone: true,
          // #1766 — the Requests tab sizes the first cycle off the entitlement.
          sessionsTotal: true,
          sessionsPerWeek: true,
          sessionMinutes: true,
          sessionsRefunded: true,
          mentorshipPlan: {
            select: {
              id: true,
              title: true,
              sessionsPerWeek: true,
              durationInMonths: true,
              sessionDurationInHours: true,
              totalSessions: true,
              expertProfileId: true,
              expertProfile: PROFILE_WITH_USER_SELECT,
            },
          },
          requestedBy: PROFILE_WITH_USER_SELECT,
          appointment: APPOINTMENT_LIST_SELECT,
        },
        orderBy: requestListOrderBy(sortOrder),
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.mentorship.count({ where: whereClause }),
    ]);

    return NextResponse.json(
      withAmountCurrency({
        // Every consumer sizes a sold plan off the plan block, so it carries the
        // weekly cap and session length the buyer bought.
        data: mentorships.map(withListPaymentCurrency).map((sub) => ({
          ...sub,
          mentorshipPlan: {
            ...sub.mentorshipPlan,
            sessionsPerWeek: soldSessionsPerWeek(sub),
            sessionDurationInHours: soldSessionMinutes(sub) / 60,
          },
        })),
        meta: pageMeta(total, page, limit),
      }),
    );
  } catch (error) {
    return bookingListFailure(error, "mentorships");
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const opened = await openEventMutation(request);
    if (!opened.ok) return opened.response;
    const { session, body } = opened;
    const result = UpdateMentorshipStatusSchema.safeParse(body);
    if (!result.success) {
      return NextResponse.json(
        {
          error: "Validation failed",
          code: "VALIDATION_FAILED",
          details: result.error.issues,
        },
        { status: 400 },
      );
    }
    const { id, status } = result.data;

    // First fetch the mentorship to validate it exists and get all necessary data
    // join-loading: allow write-path read (POST/PATCH/DELETE); joining it is a separate, named decision
    const existingMentorship = await prisma.mentorship.findUnique({
      where: { id },
      include: {
        mentorshipPlan: {
          include: {
            expertProfile: PARTY_PROFILE_SELECT,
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
                role: true,
                phone: true,
              },
            },
          },
        },
      },
    });

    if (!existingMentorship) {
      return requestNotFoundResponse("mentorship");
    }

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
        { kind: "mentorship", id },
        "You can only modify mentorships you are a participant in",
      );
    }

    const patchError = validateListRequestStatusPatch(
      status,
      isExpert,
      isPrivileged(session.user.role),
    );
    if (patchError) return patchError;

    // A decline refunds in full, so an operator who is not a party uses the staff door.
    const doorRefusal = platformCancelDoorRefusal(request, {
      privileged: isPrivileged(session.user.role),
      party: isExpert || isLearner,
    });
    if (doorRefusal) return doorRefusal;

    const actor = isExpert ? "EXPERT" : "PLATFORM";
    // The decline notice commits with the decline, so its read and render run before it opens.
    const preparedDecline =
      status === AppointmentStatus.REJECTED
        ? await prepareDeclineNotice({
            kind: "mentorship",
            requestId: id,
            actor,
          })
        : null;

    try {
      // #836 — allowed-from guard rides the WHERE; updateMany returns no
      // row, so re-read for the heavy include.
      const { holdNotices, rejectionPlan, declineNotice } =
        await prisma.$transaction(async (tx) => {
          await assertNoLiveCheckoutHold(tx, "mentorship", id);
          await assertNotBeingMoved(tx, { mentorshipId: id }, "decline");
          await transitionMentorshipRequest(tx, {
            where: { id, ...NOT_BEING_MOVED },
            to: status,
            data: { pendingPaymentUrl: null },
          });
          // The refund a paid rejection owes and the buyer's notice commit with the rejection.
          const { rejectionPlan, declineNotice } =
            status === AppointmentStatus.REJECTED
              ? await stageDeclineTx(tx, {
                  kind: "mentorship",
                  requestId: id,
                  actor,
                  prepared: preparedDecline,
                })
              : NO_DECLINE;
          return {
            rejectionPlan,
            declineNotice,
            holdNotices: await releaseDeclinedRequestHold(
              tx,
              { mentorshipId: id },
              session.user.id,
            ),
          };
        });
      await flushBackupInterestNotices(holdNotices);
      if (declineNotice) {
        await flushNotificationsAfter(declineNotice, "subscriptions.declined");
      }

      // #1004 — rejection refund through the front door, after commit.
      const rejectionRefund =
        status === AppointmentStatus.REJECTED
          ? await refundRejectedRequest({
              kind: "mentorship",
              requestId: id,
              initiatedByUserId: session.user.id,
              actor,
              plan: rejectionPlan,
            })
          : null;

      const mentorship = await prisma.mentorship.findUniqueOrThrow({
        where: { id },
        include: {
          mentorshipPlan: {
            include: {
              expertProfile: PARTY_PROFILE_SELECT,
            },
          },
          ...REQUEST_WITH_BUYER_AND_APPOINTMENT,
        },
      });

      return NextResponse.json(
        withAmountCurrency({
          data: withPlanCurrency(withListPaymentCurrency(mentorship)),
          rejectionRefund,
        }),
      );
    } catch (error) {
      if (error instanceof BookingRuleError) throw error;
      Sentry.captureException(
        error instanceof Error ? error : new Error(String(error)),
        { tags: { subsystem: "bookings" } },
      );
      console.error(
        "Transaction error:",
        error instanceof Error ? error.message : "Unknown error",
      );
      throw error;
    }
  } catch (error) {
    if (
      error instanceof IllegalTransitionError ||
      error instanceof BookingRuleError
    ) {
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
