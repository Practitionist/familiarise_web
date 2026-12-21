/**
 * POST /api/organizations/[orgId]/appointments/[appointmentId]/allocate
 *
 * Allows an authorized organization governance actor (`OWNER` or `MAINTAINER`,
 * holding `appointments.allocate.calendarRead`) to allocate calendar slots on
 * behalf of the organization for an org-funded 1:1 consultation or subscription
 * booking that is awaiting scheduling.
 *
 * Security & Integrity Guarantees:
 * - Requires active membership with `appointments.allocate.calendarRead`.
 * - Scopes the appointment lookup to `organizationId: orgId` (accepting either
 *   `Appointment.id` or the child `consultationId` / `subscriptionId` surfaced
 *   in the Unscheduled queue).
 * - Verifies `isActForOrgBooking` and `isOrgFundedByOrg` so PERSONAL-rail
 *   bookings merely tagged with the organization cannot be mutated by org
 *   admins.
 * - Allocates only a booking the expert already APPROVED; PENDING and
 *   APPROVED_PENDING_PAYMENT answer 409 `EXPERT_APPROVAL_REQUIRED`.
 * - Delegates slot validation and conflict checks to `allocate` (lib/booking/allocation)
 *   with `override: false` (never bypassing the delivering expert's published
 *   availability).
 * - Records an immutable `OrgAuditLog` row with the mandatory `overrideReason`.
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AppointmentStatus } from "@prisma/client";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { isActForOrgBooking, isOrgFundedByOrg } from "@/lib/booking/org-actor";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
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
    permission: "appointments.allocate.calendarRead",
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
    const appointment = await prisma.appointment.findFirst({
      where: {
        organizationId: orgId,
        OR: [
          { id: appointmentId },
          { consultationId: appointmentId },
          { mentorshipId: appointmentId },
        ],
      },
      select: {
        id: true,
        organizationId: true,
        consultationId: true,
        mentorshipId: true,
        consultation: { select: { status: true } },
        mentorship: { select: { status: true } },
      },
    });

    if (!appointment || !isActForOrgBooking(appointment)) {
      return NextResponse.json(
        {
          error:
            "Appointment not found or not eligible for organization slot allocation.",
          code: "APPOINTMENT_NOT_FOUND",
        },
        { status: 404 },
      );
    }

    const fundedByOrg = await isOrgFundedByOrg(appointment, orgId);
    if (!fundedByOrg) {
      return NextResponse.json(
        {
          error:
            "Only bookings funded by the organization's wallet, invoice, or license rail can be allocated on behalf of the organization.",
          code: "NOT_ORG_FUNDED",
        },
        { status: 403 },
      );
    }

    // A sponsor org schedules only what the expert already approved; the
    // narrowed CAS from-set below holds the same line at write time.
    const requestStatus =
      appointment.consultation?.status ?? appointment.mentorship?.status;
    if (requestStatus !== AppointmentStatus.APPROVED) {
      return NextResponse.json(
        {
          error:
            "The expert has to approve this booking before the organisation can set its times.",
          code: "EXPERT_APPROVAL_REQUIRED",
        },
        { status: 409 },
      );
    }

    const eventType = appointment.consultationId
      ? ("consultation" as const)
      : ("subscription" as const);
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
        }),
    );

    if (!result.success) {
      return NextResponse.json(
        {
          error: result.error ?? "Could not allocate slots for this booking.",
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

    try {
      await prisma.orgAuditLog.create({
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
    } catch (auditErr) {
      Sentry.captureException(
        auditErr instanceof Error ? auditErr : new Error(String(auditErr)),
        {
          tags: {
            subsystem: "enterprise",
            route: "org_appointment_allocate_audit",
          },
        },
      );
      await recordSystemErrorSafe({
        organizationId: orgId,
        category: "MEMBER",
        summary:
          "Failed to persist OrgAuditLog after allocating slots for organization booking",
        err: auditErr,
        context: {
          appointmentId: appointment.id,
          eventType,
          eventId,
          mode,
          overrideReason: body.overrideReason,
        },
      });
    }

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
      { error: "Failed to allocate slots for organization booking." },
      { status: 500 },
    );
  }
}
