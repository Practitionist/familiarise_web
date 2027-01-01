/**
 * POST /api/organizations/[orgId]/appointments/[appointmentId]/allocate
 *
 * Allows an authorized organization governance actor (`OWNER` or `MAINTAINER`,
 * holding `appointments.allocate`) to allocate calendar slots on
 * behalf of the organization for an org-funded 1:1 consultation or mentorship
 * booking that is awaiting scheduling.
 *
 * Security & Integrity Guarantees:
 * - Requires active membership with `appointments.allocate`.
 * - Scopes the appointment lookup to `organizationId: orgId` (accepting either
 *   `Appointment.id` or the child `consultationId` / `mentorshipId` surfaced
 *   in the Unscheduled queue).
 * - Verifies `isActForOrgBooking` and `isOrgFundedByOrg` so PERSONAL-rail
 *   bookings merely tagged with the organization cannot be mutated by org
 *   admins.
 * - Allocates only a booking the expert already APPROVED; PENDING and
 *   APPROVED_PENDING_PAYMENT answer 409 `EXPERT_APPROVAL_REQUIRED`.
 * - Sets no times for an expert who has left the organisation: only they can
 *   (409 `EXPERT_LEFT_ORGANISATION`).
 * - Delegates slot validation and conflict checks to `allocate` (lib/booking/allocation)
 *   with `override: false` (never bypassing the delivering expert's published
 *   availability).
 * - Records an immutable `OrgAuditLog` row with the mandatory `overrideReason`
 *   inside the allocation's transaction, so it exists exactly when the sessions do.
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AppointmentStatus, type Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import {
  EXPERT_LEFT_ORG_MESSAGE,
  expertHasLeftOrg,
  isActForOrgBooking,
  isOrgFundedByOrg,
} from "@/lib/booking/org-actor";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { applyRateLimit, eventMutationLimiter } from "@/lib/rate-limit";
import { allocate } from "@/lib/booking/allocation";
import { requestDeadline } from "@/lib/api/request-budget";
import { slotStartsSchema } from "@/schemas/slotAllocation/validationSchemas";

const OVERRIDE_REASON_MESSAGE =
  "Give a reason of at least 5 characters for placing this booking.";

const AllocateOrgBookingBodySchema = z
  .object({
    isAuto: z.boolean().optional().default(true),
    slots: slotStartsSchema.min(1).optional(),
    overrideReason: z
      .string({
        error: OVERRIDE_REASON_MESSAGE,
      })
      .trim()
      .min(5, OVERRIDE_REASON_MESSAGE)
      .max(500),
  })
  .superRefine((val, ctx) => {
    if (!val.isAuto && (!val.slots || val.slots.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["slots"],
        message:
          "At least one slot ISO timestamp is required for manual allocation.",
      });
    }
  });

/** What the route reads of the booking: its request's status and the expert its plan names. */
const ORG_ALLOCATE_SELECT = {
  id: true,
  organizationId: true,
  consultationId: true,
  mentorshipId: true,
  consultation: {
    select: {
      status: true,
      consultationPlan: { select: { expertProfileId: true } },
    },
  },
  mentorship: {
    select: {
      status: true,
      mentorshipPlan: { select: { expertProfileId: true } },
    },
  },
} satisfies Prisma.AppointmentSelect;

type OrgAllocateBooking = Prisma.AppointmentGetPayload<{
  select: typeof ORG_ALLOCATE_SELECT;
}>;

/** The booking the organisation may place, or the answer when it may not. */
async function placeableBooking(
  appointment: OrgAllocateBooking | null,
  orgId: string,
): Promise<{ booking: OrgAllocateBooking } | { refusal: NextResponse }> {
  const refuse = (error: string, code: string, status: number) => ({
    refusal: NextResponse.json({ error, code }, { status }),
  });
  if (!appointment || !isActForOrgBooking(appointment)) {
    return refuse(
      "Appointment not found or not eligible for organization slot allocation.",
      "APPOINTMENT_NOT_FOUND",
      404,
    );
  }
  if (!(await isOrgFundedByOrg(appointment, orgId))) {
    return refuse(
      "Only bookings funded by the organization's wallet, invoice, or license rail can be allocated on behalf of the organization.",
      "NOT_ORG_FUNDED",
      403,
    );
  }
  // A sponsor org schedules only what the expert already approved; the
  // narrowed CAS from-set below holds the same line at write time.
  const requestStatus =
    appointment.consultation?.status ?? appointment.mentorship?.status;
  if (requestStatus !== AppointmentStatus.APPROVED) {
    return refuse(
      "The expert has to approve this booking before the organisation can set its times.",
      "EXPERT_APPROVAL_REQUIRED",
      409,
    );
  }
  const expertProfileId =
    appointment.consultation?.consultationPlan.expertProfileId ??
    appointment.mentorship?.mentorshipPlan.expertProfileId;
  if (expertProfileId && (await expertHasLeftOrg(orgId, expertProfileId))) {
    return refuse(EXPERT_LEFT_ORG_MESSAGE, "EXPERT_LEFT_ORGANISATION", 409);
  }
  return { booking: appointment };
}

/** A refused allocation's answer, with a Retry-After when the allocator named one. */
function allocationRefusal(
  result: Awaited<ReturnType<typeof allocate>>,
): NextResponse {
  return NextResponse.json(
    {
      error: result.error ?? "Could not set the times for this booking.",
      code: result.errorCode,
      placeableSessions: result.placeableSessions,
      requiredSessions: result.requiredSessions,
      takenSlotStarts: result.takenSlotStarts,
      retryAfterSeconds: result.retryAfterSeconds,
    },
    {
      status: result.httpStatus ?? 409,
      headers:
        result.retryAfterSeconds === undefined
          ? undefined
          : { "Retry-After": String(result.retryAfterSeconds) },
    },
  );
}

export async function POST(
  req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; appointmentId: string }>;
  },
) {
  // The allocation runs on a budget from the instant the request started.
  const deadline = requestDeadline();
  const { orgId, appointmentId } = await params;

  const access = await requireOrgAccess(orgId, {
    permission: "appointments.allocate",
    requireActive: true,
  });
  if (access.error) return access.error;

  const rl = await applyRateLimit(eventMutationLimiter, access.session.user.id);
  if (rl) return rl;

  const raw = await req.json().catch(() => null);
  const parsed = AllocateOrgBookingBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error:
          parsed.error.issues[0]?.message ??
          "Invalid slot allocation request payload.",
        detail: parsed.error.flatten(),
      },
      { status: 400 },
    );
  }
  const body = parsed.data;

  try {
    const found = await prisma.appointment.findFirst({
      relationLoadStrategy: "join",
      where: {
        organizationId: orgId,
        OR: [
          { id: appointmentId },
          { consultationId: appointmentId },
          { mentorshipId: appointmentId },
        ],
      },
      select: ORG_ALLOCATE_SELECT,
    });

    const placeable = await placeableBooking(found, orgId);
    if ("refusal" in placeable) return placeable.refusal;
    const appointment = placeable.booking;

    const eventType = appointment.consultationId
      ? ("consultation" as const)
      : ("mentorship" as const);
    const eventId = (appointment.consultationId ?? appointment.mentorshipId)!;
    const mode = body.isAuto ? ("auto" as const) : ("manual" as const);

    const result = await Sentry.startSpan(
      { op: "booking.allocate.org", name: `allocate.org.${eventType}` },
      () =>
        allocate({
          eventType,
          eventId,
          mode,
          slots: body.slots,
          idempotencyKey: req.headers.get("Idempotency-Key") ?? undefined,
          // Never re-plan an already-scheduled booking (409 ALREADY_ALLOCATED).
          initialAllocation: true,
          override: false,
          allowPartial: false,
          topUp: false,
          approvableFrom: [AppointmentStatus.APPROVED],
          actorUserId: access.session.user.id,
          deadline,
          // The audit row commits or rolls back with the sessions.
          inTx: async (tx) => {
            await tx.orgAuditLog.create({
              data: {
                organizationId: orgId,
                actorOrgMembershipId: access.member.id,
                category: "MEMBER",
                action: AUDIT_ACTIONS.MEMBER.APPOINTMENT_ALLOCATED_FOR_ORG,
                description:
                  "Allocated calendar slots for a booking on behalf of the organization",
                details: {
                  appointmentId: appointment.id,
                  eventType,
                  eventId,
                  mode,
                  slots: body.slots ?? null,
                  overrideReason: body.overrideReason,
                },
              },
            });
          },
        }),
    );

    if (!result.success) return allocationRefusal(result);

    return NextResponse.json({
      data: result.appointments,
      warnings: result.warnings,
      partial: result.partial,
      placedSessions: result.placedSessions,
      requiredSessions: result.requiredSessions,
      unplacedSessions: result.unplacedSessions,
    });
  } catch (err) {
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "enterprise", route: "org_appointment_allocate" } },
    );
    return NextResponse.json(
      { error: "Could not set the times for this booking." },
      { status: 500 },
    );
  }
}
