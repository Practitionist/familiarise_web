import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { PlatformRole } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";

import { malformedIdResponse } from "@/lib/api/parse";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import {
  DISPUTE_RECEIPT_SELECT,
  disputeReceiptOf,
} from "@/lib/backoffice/dispute-receipt";
import { logPaymentView, paymentViewOf } from "@/lib/backoffice/payment-views";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import {
  withSettlementCurrency,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";
import { readDisputeFigures } from "@/lib/payments/wallet-dispute";
import { isId } from "@/schemas/common/id";

interface RouteParams {
  params: Promise<{
    disputeId: string;
  }>;
}

/** Attendance evidence in words; a session whose call record is not stored yet is pending, never absence. */
function attendanceSummary(present: number, pending: number): string {
  const pendingNote =
    pending > 0
      ? ` Attendance for ${pending} session(s) is still being read from the call record, so absence cannot be inferred for them yet.`
      : "";
  if (present > 0) {
    return `${present} attendance record(s) across the booking's sessions.${pendingNote}`;
  }
  return pending > 0
    ? pendingNote.trim()
    : "No attendance was recorded for this booking.";
}

export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    const auth = await requireBackofficeSurface("disputes.read");
    if (auth.error) return auth.error;

    const parsedRole = z
      .nativeEnum(PlatformRole)
      .safeParse(auth.session.user.role);
    const canManageDisputes =
      parsedRole.success &&
      hasBackofficePermission(parsedRole.data, "disputes.manage");

    const resolvedParams = await params;
    const malformed = malformedIdResponse(resolvedParams.disputeId);
    if (malformed) return malformed;

    const dispute = await prisma.dispute.findUnique({
      relationLoadStrategy: "join",
      where: { id: resolvedParams.disputeId },
      select: {
        id: true,
        disputeId: true,
        amountPaise: true,
        status: true,
        reason: true,
        paymentGateway: true,
        paymentId: true,
        dueAt: true,
        isChargeRefundable: true,
        ...(canManageDisputes ? { evidence: true } : {}),
        evidenceSubmittedAt: true,
        assignedToUserId: true,
        assignedTo: { select: { id: true, name: true } },
        createdAt: true,
        updatedAt: true,
        deductedAmountPaise: true,
        fees: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            phase: true,
            amountPaise: true,
            reversedAt: true,
            expertProfile: { select: { user: { select: { name: true } } } },
            organization: { select: { name: true } },
          },
        },
        ...DISPUTE_RECEIPT_SELECT,
        payment: {
          select: {
            id: true,
            paymentIntent: true,
            paymentStatus: true,
            amountPaise: true,
            paymentMethod: true,
            createdAt: true,
            // Billing contact details follow the evidence gate.
            user: {
              select: {
                id: true,
                name: true,
                ...(canManageDisputes ? { email: true } : {}),
              },
            },
            appointment: {
              select: {
                ...BOOKING_TITLE_SELECT,
                createdAt: true,
                occurrences: {
                  where: { deletedAt: null },
                  orderBy: { startsAt: "asc" },
                  select: {
                    id: true,
                    startsAt: true,
                    endsAt: true,
                    completionStatus: true,
                    outcome: true,
                    meeting: { select: { attendanceSettledAt: true } },
                    // Stream's settled record: one row per device stay.
                    presences: {
                      where: {
                        meeting: { attendanceSettledAt: { not: null } },
                      },
                      select: { userId: true },
                    },
                  },
                },
                supportCases: {
                  orderBy: { createdAt: "desc" },
                  select: {
                    id: true,
                    status: true,
                    category: true,
                    referenceNumber: true,
                    priority: true,
                    createdAt: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!dispute) {
      return NextResponse.json({ error: "Dispute not found" }, { status: 404 });
    }

    const appt = dispute.payment?.appointment ?? null;
    const occurrences = appt?.occurrences ?? [];
    // A call whose Stream record is not stored yet says nothing about who attended.
    const pendingSessions = occurrences.filter(
      (o) => o.meeting && !o.meeting.attendanceSettledAt,
    ).length;
    // One per person per session, however many devices they joined from.
    const allAttendances = occurrences.flatMap((o) => [
      ...new Set(o.presences.map((p) => p.userId)),
    ]);
    const supportCases = appt?.supportCases ?? [];

    const mergedSupportThreads = [
      ...supportCases.map((c) => ({
        id: c.id,
        status: String(c.status),
        category: c.category,
        referenceNumber: c.referenceNumber,
        ticketStatus: c.status,
        priority: c.priority,
        createdAt: c.createdAt,
      })),
    ].sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    const evidencePack = {
      booking: appt
        ? {
            appointmentId: appt.id,
            appointmentType: appt.appointmentType,
            createdAt: appt.createdAt,
          }
        : null,
      occurrences: {
        total: occurrences.length,
        completedCount: occurrences.filter(
          (o) => o.completionStatus === "COMPLETED",
        ).length,
        outcomes: occurrences.map((o) => ({
          id: o.id,
          startsAt: o.startsAt,
          endsAt: o.endsAt,
          completionStatus: o.completionStatus,
          outcome: o.outcome,
        })),
      },
      attendance: {
        presentCount: allAttendances.length,
        recordsFound: allAttendances.length > 0,
        pendingSessions,
        summary: attendanceSummary(allAttendances.length, pendingSessions),
      },
      supportHistory: {
        ticketCount: mergedSupportThreads.length,
        openCount: mergedSupportThreads.filter(
          (item) => item.status !== "RESOLVED" && item.status !== "CLOSED",
        ).length,
        threads: mergedSupportThreads,
      },
    };

    const sanitizedAppointment = appt
      ? {
          id: appt.id,
          appointmentType: appt.appointmentType,
          createdAt: appt.createdAt,
          occurrences: occurrences.map((o) => ({
            id: o.id,
            startsAt: o.startsAt,
            endsAt: o.endsAt,
            completionStatus: o.completionStatus,
            outcome: o.outcome,
          })),
        }
      : null;

    const {
      fees,
      organization: _organization,
      walletTopUp: _walletTopUp,
      invoiceReceipt: _invoiceReceipt,
      parkedCapture: _parkedCapture,
      ...facts
    } = dispute;
    // A dispute of an organisation's top-up or invoice is no one person's.
    if (dispute.payment) {
      logPaymentView({
        ...paymentViewOf(req.headers),
        actorUserId: auth.session.user.id,
        screen: "dispute",
        customerUserIds: [dispute.payment.user.id],
      });
    }
    const figures = dispute.organization
      ? (await readDisputeFigures(prisma, dispute.organization.id))(dispute)
      : { walletHeldPaise: 0, walletOwedPaise: 0 };
    return NextResponse.json(
      withAmountCurrency({
        ...withSettlementCurrency(facts),
        ...figures,
        receipt: disputeReceiptOf(dispute),
        fees: fees.map(({ expertProfile, organization, ...fee }) => ({
          ...fee,
          paidBy: organization?.name ?? expertProfile?.user.name ?? null,
          paidByOrganisation: organization !== null,
        })),
        payment: dispute.payment
          ? {
              ...withSettlementCurrency(dispute.payment),
              appointment: sanitizedAppointment,
              booking: bookingRefOf(appt),
            }
          : null,
        evidencePack: canManageDisputes ? evidencePack : null,
      }),
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "admin" } },
    );
    console.error("Admin dispute details error:", error);
    return NextResponse.json(
      { error: "Failed to fetch dispute details" },
      { status: 500 },
    );
  }
}

/** Assignment coordinates the gateway chargeback owner; it does not move money. */
export const PATCH = withOpsAction(
  "disputes.manage",
  "dispute.assign",
  {
    assignedToUserId: z.string().min(1).nullable(),
    expectedUpdatedAt: z.coerce.date(),
  },
  {
    mode: "tx",
    run: async (tx, { body, params }) => {
      const before = isId(params.disputeId ?? "")
        ? await tx.dispute.findUnique({
            where: { id: params.disputeId },
            select: { id: true, assignedToUserId: true, updatedAt: true },
          })
        : null;
      if (!before) throw new OpsRefusal("NOT_FOUND", "Dispute not found", 404);
      if (body.assignedToUserId) {
        const assignee = await tx.user.findFirst({
          where: { id: body.assignedToUserId, role: "ADMIN", banned: false },
          select: { id: true },
        });
        if (!assignee)
          throw new OpsRefusal(
            "INVALID_ASSIGNEE",
            "Choose an active administrator for gateway chargeback ownership.",
            400,
          );
      }
      const changed = await tx.dispute.updateMany({
        where: {
          id: before.id,
          updatedAt: body.expectedUpdatedAt,
          assignedToUserId: before.assignedToUserId,
        },
        data: { assignedToUserId: body.assignedToUserId },
      });
      if (changed.count !== 1)
        throw new OpsRefusal(
          "CONFLICT",
          "This dispute changed. Refresh it before assigning an owner.",
          409,
        );
      return {
        target: { kind: "Dispute", id: before.id },
        before: { assignedToUserId: before.assignedToUserId },
        after: { assignedToUserId: body.assignedToUserId },
        response: { success: true },
      };
    },
  },
);
