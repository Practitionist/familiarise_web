/**
 * Appointment detail for the detail page. Authz is the shared participation
 * gate (capability, not PlatformRole) + platform ADMIN/STAFF; no org-party
 * surface here — an org operator's grant never widens read access (ADR 20).
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { AppointmentIdParams } from "@/schemas/support";
import { parseRouteParams, supportError } from "@/lib/api/support-http";
import {
  authorizeAppointment,
  appointmentAuthzError,
} from "@/lib/api/appointment-access";
import { stageNewBookingRequestEmail } from "@/lib/email/senders/booking";
import { deriveTransactionId } from "@/lib/novu/outbox";
import { scopedHref } from "@/lib/novu/resolve-href";
import { stageBell } from "@/lib/novu/stage-bell";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import { applyRateLimit, eventMutationLimiter } from "@/lib/rate-limit";

const DETAIL_ROUTE = "appointments.detail";

const patchRequestNotesSchema = z.object({
  requestNotes: z.string().trim().max(2000).nullable(),
});

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ appointmentId: string }> },
) {
  const id = await parseRouteParams(AppointmentIdParams, params, {
    route: DETAIL_ROUTE,
  });
  if (!id.ok) return id.response;
  const { appointmentId } = id.data;
  try {
    const auth = await authorizeAppointment(appointmentId);
    if ("code" in auth) {
      return appointmentAuthzError(auth, {
        route: DETAIL_ROUTE,
        appointmentId,
      });
    }
    return NextResponse.json({ data: auth.detail });
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: DETAIL_ROUTE, action: "get", appointmentId },
    });
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ appointmentId: string }> },
) {
  const id = await parseRouteParams(AppointmentIdParams, params, {
    route: DETAIL_ROUTE,
  });
  if (!id.ok) return id.response;
  const { appointmentId } = id.data;

  try {
    const auth = await authorizeAppointment(appointmentId);
    if ("code" in auth) {
      return appointmentAuthzError(auth, {
        route: DETAIL_ROUTE,
        appointmentId,
      });
    }

    const rl = await applyRateLimit(
      eventMutationLimiter,
      `appointment-notes:${auth.userId}`,
    );
    if (rl) return rl;

    const parsed = patchRequestNotesSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) {
      return supportError({
        status: 400,
        code: "VALIDATION_FAILED",
        detail: parsed.error.flatten(),
        context: { route: DETAIL_ROUTE, action: "patch", appointmentId },
      });
    }

    const { appointment } = auth.detail;
    const hasSucceededPayment = appointment.payments.some(
      (p) => p.paymentStatus === "SUCCEEDED",
    );
    if (hasSucceededPayment) {
      return NextResponse.json(
        { error: "Paid bookings cannot modify request notes." },
        { status: 409 },
      );
    }

    const consultation = appointment.consultation;
    const subscription = appointment.mentorship;

    if (consultation) {
      if (consultation.requestedBy.userId !== auth.userId) {
        return supportError({
          status: 403,
          code: "FORBIDDEN",
          context: { route: DETAIL_ROUTE, action: "patch", appointmentId },
        });
      }
      const consultantUserId =
        consultation.consultationPlan.expertProfile.userId;
      const consultantProfileId =
        consultation.consultationPlan.expertProfile.id;
      const dashboardUrl = scopedHref({
        organizationId: appointment.organizationId,
        surface: "requests",
        personal: { kind: "consultant", profileId: consultantProfileId },
      });
      const bucket = Math.floor(Date.now() / 300_000);
      const updated = await prisma.$transaction(async (tx) => {
        const res = await tx.consultation.updateMany({
          where: {
            id: consultation.id,
            status: "PENDING",
            appointment: {
              is: { payments: { none: { paymentStatus: "SUCCEEDED" } } },
            },
          },
          data: { requestNotes: parsed.data.requestNotes },
        });
        if (res.count > 0 && consultantUserId) {
          const dedupeKey = `request-notes-updated:${appointmentId}:${bucket}`;
          const payload = {
            ...notificationScope(appointment.organizationId),
            requestId: consultation.id,
            consulteeName: consultation.requestedBy.user.name ?? "A consultee",
            planTitle: consultation.consultationPlan.title,
            appointmentType: "Consultation",
            dashboardUrl,
          };
          const transactionId = deriveTransactionId(
            NOVU_WORKFLOWS.NEW_BOOKING_REQUEST,
            [consultantUserId],
            payload,
            dedupeKey,
          );
          const beforeBell = tx.notificationOutbox?.findUnique
            ? await tx.notificationOutbox.findUnique({
                where: { transactionId },
                select: { id: true },
              })
            : null;
          const bell = await stageBell(tx, {
            workflowId: NOVU_WORKFLOWS.NEW_BOOKING_REQUEST,
            recipients: [consultantUserId],
            payload,
            dedupeKey,
          });
          return {
            count: res.count,
            bell: beforeBell ? null : bell,
            deduplicated: Boolean(beforeBell),
          };
        }
        return { count: res.count, bell: null, deduplicated: true };
      });
      if (updated.count === 0) {
        return NextResponse.json(
          { error: "Request can only be edited while pending approval." },
          { status: 409 },
        );
      }
      const emailRows =
        consultantUserId && !updated.deduplicated
          ? await stageNewBookingRequestEmail(prisma, {
              requestId: `${consultation.id}:notes:${bucket}`,
              consultantUserId,
              consultantName:
                consultation.consultationPlan.expertProfile.user?.name ??
                "Consultant",
              consulteeName:
                consultation.requestedBy.user.name ?? "A consultee",
              planTitle: consultation.consultationPlan.title,
              appointmentType: "Consultation",
              reviewUrl: dashboardUrl,
            }).catch(() => [])
          : [];
      await flushNotificationsAfter(
        {
          bells: [updated.bell],
          emails: [
            {
              rows: emailRows,
              emailType: "NEW_BOOKING_REQUEST",
            },
          ],
        },
        "appointment-notes.consultation",
      );
      return NextResponse.json({
        data: { requestNotes: parsed.data.requestNotes },
      });
    }

    if (subscription) {
      if (subscription.requestedBy.userId !== auth.userId) {
        return supportError({
          status: 403,
          code: "FORBIDDEN",
          context: { route: DETAIL_ROUTE, action: "patch", appointmentId },
        });
      }
      const consultantUserId = subscription.mentorshipPlan.expertProfile.userId;
      const consultantProfileId = subscription.mentorshipPlan.expertProfile.id;
      const dashboardUrl = scopedHref({
        organizationId: appointment.organizationId,
        surface: "requests",
        personal: { kind: "consultant", profileId: consultantProfileId },
      });
      const bucket = Math.floor(Date.now() / 300_000);
      const updated = await prisma.$transaction(async (tx) => {
        const res = await tx.mentorship.updateMany({
          where: {
            id: subscription.id,
            status: "PENDING",
            appointment: {
              is: { payments: { none: { paymentStatus: "SUCCEEDED" } } },
            },
          },
          data: { requestNotes: parsed.data.requestNotes },
        });
        if (res.count > 0 && consultantUserId) {
          const dedupeKey = `request-notes-updated:${appointmentId}:${bucket}`;
          const payload = {
            ...notificationScope(appointment.organizationId),
            requestId: subscription.id,
            consulteeName: subscription.requestedBy.user.name ?? "A consultee",
            planTitle: subscription.mentorshipPlan.title,
            appointmentType: "Subscription",
            dashboardUrl,
          };
          const transactionId = deriveTransactionId(
            NOVU_WORKFLOWS.NEW_BOOKING_REQUEST,
            [consultantUserId],
            payload,
            dedupeKey,
          );
          const beforeBell = tx.notificationOutbox?.findUnique
            ? await tx.notificationOutbox.findUnique({
                where: { transactionId },
                select: { id: true },
              })
            : null;
          const bell = await stageBell(tx, {
            workflowId: NOVU_WORKFLOWS.NEW_BOOKING_REQUEST,
            recipients: [consultantUserId],
            payload,
            dedupeKey,
          });
          return {
            count: res.count,
            bell: beforeBell ? null : bell,
            deduplicated: Boolean(beforeBell),
          };
        }
        return { count: res.count, bell: null, deduplicated: true };
      });
      if (updated.count === 0) {
        return NextResponse.json(
          { error: "Request can only be edited while pending approval." },
          { status: 409 },
        );
      }
      const emailRows =
        consultantUserId && !updated.deduplicated
          ? await stageNewBookingRequestEmail(prisma, {
              requestId: `${subscription.id}:notes:${bucket}`,
              consultantUserId,
              consultantName:
                subscription.mentorshipPlan.expertProfile.user?.name ??
                "Consultant",
              consulteeName:
                subscription.requestedBy.user.name ?? "A consultee",
              planTitle: subscription.mentorshipPlan.title,
              appointmentType: "Subscription",
              reviewUrl: dashboardUrl,
            }).catch(() => [])
          : [];
      await flushNotificationsAfter(
        {
          bells: [updated.bell],
          emails: [
            {
              rows: emailRows,
              emailType: "NEW_BOOKING_REQUEST",
            },
          ],
        },
        "appointment-notes.subscription",
      );
      return NextResponse.json({
        data: { requestNotes: parsed.data.requestNotes },
      });
    }

    return NextResponse.json(
      { error: "This booking type does not support request notes." },
      { status: 400 },
    );
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: DETAIL_ROUTE, action: "patch", appointmentId },
    });
  }
}
