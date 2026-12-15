import { PARTY_PROFILE_SELECT } from "@/lib/booking/list-selects";
import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { AppointmentStatus, TrialStatus } from "@prisma/client";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  APPROVAL_PAYMENT_EXPIRATION_MS,
  APPROVAL_PAYMENT_REMINDER_MS,
} from "@/lib/payments/constants";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

/**
 * GET /api/dashboard/admin/approval-payments
 * Fetch all consultations and subscriptions that are in APPROVED_PENDING_PAYMENT status
 * The Appointments "Awaiting payment" tab (#1527 Q9): both trees read it, so
 * it is gated on `appointments.manage` (it used to be ADMIN-only).
 */
export async function GET() {
  try {
    const auth = await requireBackofficeSurface("appointments.manage");
    if (auth.error) return auth.error;

    // Three fully independent reads — run concurrently instead of paying the
    // sum of three round trips serially.
    //
    // take: 200 (newest first) caps these admin-wide scans: this endpoint is a
    // live monitoring table, not an audit export, and APPROVED_PENDING_PAYMENT
    // rows are transient (pay-link window + sweeper). Without a bound the query
    // cost grows unboundedly with platform history.
    const TAKE_LIMIT = 200;

    const [pendingConsultations, pendingSubscriptions, pendingTrials] =
      await Promise.all([
        // Consultations with APPROVED_PENDING_PAYMENT status
        prisma.consultation.findMany({
          relationLoadStrategy: "join",
          where: {
            status: AppointmentStatus.APPROVED_PENDING_PAYMENT,
          },
          include: {
            consultationPlan: {
              include: {
                expertProfile: PARTY_PROFILE_SELECT,
              },
            },
            requestedBy: {
              include: {
                user: {
                  select: {
                    name: true,
                    email: true,
                  },
                },
              },
            },
            appointment: {
              include: {
                payments: {
                  where: {
                    paymentStatus: {
                      in: ["PENDING"],
                    },
                  },
                  orderBy: {
                    createdAt: "desc",
                  },
                  take: 1,
                },
              },
            },
          },
          orderBy: {
            updatedAt: "desc",
          },
          take: TAKE_LIMIT,
        }),

        // Subscriptions with APPROVED_PENDING_PAYMENT status
        prisma.mentorship.findMany({
          relationLoadStrategy: "join",
          where: {
            status: AppointmentStatus.APPROVED_PENDING_PAYMENT,
          },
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
                    name: true,
                    email: true,
                  },
                },
              },
            },
            appointment: {
              include: {
                payments: {
                  where: {
                    paymentStatus: {
                      in: ["PENDING"],
                    },
                  },
                  orderBy: {
                    createdAt: "desc",
                  },
                  take: 1,
                },
              },
            },
          },
          orderBy: {
            updatedAt: "desc",
          },
          take: TAKE_LIMIT,
        }),

        // Paid trials the consultant accepted but the learner hasn't paid for.
        // Support needs these alongside consultations/subscriptions — the failure
        // mode is identical (accepted, slot held, money not collected).
        prisma.trial.findMany({
          relationLoadStrategy: "join",
          where: { status: TrialStatus.AWAITING_PAYMENT },
          include: {
            mentorshipPlan: {
              include: {
                expertProfile: PARTY_PROFILE_SELECT,
              },
            },
            learnerProfile: {
              include: { user: { select: { name: true, email: true } } },
            },
          },
          orderBy: { updatedAt: "desc" },
          take: TAKE_LIMIT,
        }),
      ]);

    // Transform data into a consistent format
    const approvalPayments = [
      ...pendingConsultations.map((consultation) => {
        // #1703 D2 — the minted Payment carries the deadline (a re-mint moves
        // only that row); the approval stamp is the pre-mint fallback.
        const expiresAt =
          consultation.appointment?.payments[0]?.expiresAt ??
          new Date(
            consultation.updatedAt.getTime() + APPROVAL_PAYMENT_EXPIRATION_MS,
          );
        const now = Date.now();
        const timeUntilExpiry = expiresAt.getTime() - now;
        const isExpired = timeUntilExpiry < 0;
        const isExpiringSoon =
          !isExpired && timeUntilExpiry < APPROVAL_PAYMENT_REMINDER_MS;

        return {
          id: consultation.id,
          appointmentId: consultation.appointment?.id ?? null,
          type: "consultation" as const,
          title: consultation.consultationPlan?.title || "Consultation",
          consultantName:
            consultation.consultationPlan?.expertProfile?.user?.name ||
            "Unknown Consultant",
          consultantEmail:
            consultation.consultationPlan?.expertProfile?.user?.email || "",
          consulteeName:
            consultation.requestedBy?.user?.name || "Unknown Consultee",
          consulteeEmail: consultation.requestedBy?.user?.email || "",
          amountPaise: consultation.consultationPlan?.pricePaise || 0,
          currency: SETTLEMENT_CURRENCY,
          paymentUrl: consultation.pendingPaymentUrl || "",
          approvedAt: consultation.updatedAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          isExpired,
          isExpiringSoon,
          status: consultation.status,
        };
      }),
      ...pendingSubscriptions.map((subscription) => {
        // #1703 D2 — same source as the consultation branch above.
        const expiresAt =
          subscription.appointment?.payments[0]?.expiresAt ??
          new Date(
            subscription.updatedAt.getTime() + APPROVAL_PAYMENT_EXPIRATION_MS,
          );
        const now = Date.now();
        const timeUntilExpiry = expiresAt.getTime() - now;
        const isExpired = timeUntilExpiry < 0;
        const isExpiringSoon =
          !isExpired && timeUntilExpiry < APPROVAL_PAYMENT_REMINDER_MS;

        return {
          id: subscription.id,
          appointmentId: subscription.appointment?.id ?? null,
          type: "subscription" as const,
          title: subscription.mentorshipPlan?.title || "Subscription",
          consultantName:
            subscription.mentorshipPlan?.expertProfile?.user?.name ||
            "Unknown Consultant",
          consultantEmail:
            subscription.mentorshipPlan?.expertProfile?.user?.email || "",
          consulteeName:
            subscription.requestedBy?.user?.name || "Unknown Consultee",
          consulteeEmail: subscription.requestedBy?.user?.email || "",
          amountPaise: subscription.mentorshipPlan?.pricePaise || 0,
          currency: SETTLEMENT_CURRENCY,
          paymentUrl: subscription.pendingPaymentUrl || "",
          approvedAt: subscription.updatedAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          isExpired,
          isExpiringSoon,
          status: subscription.status,
        };
      }),
      ...pendingTrials.map((trial) => {
        // Trials carry a real deadline instead of the window assumed above.
        const expiresAt = trial.paymentDueAt ?? trial.updatedAt;
        const timeUntilExpiry = expiresAt.getTime() - Date.now();
        const isExpired = timeUntilExpiry < 0;
        const isExpiringSoon =
          !isExpired && timeUntilExpiry < 24 * 60 * 60 * 1000;

        return {
          id: trial.id,
          appointmentId: trial.appointmentId,
          type: "trial" as const,
          title: `${trial.mentorshipPlan?.title ?? "Trial"} — trial`,
          consultantName:
            trial.mentorshipPlan?.expertProfile?.user?.name ||
            "Unknown Consultant",
          consultantEmail:
            trial.mentorshipPlan?.expertProfile?.user?.email || "",
          consulteeName:
            trial.learnerProfile?.user?.name || "Unknown Consultee",
          consulteeEmail: trial.learnerProfile?.user?.email || "",
          amountPaise: Number(trial.mentorshipPlan?.trialPricePaise ?? 0),
          currency: SETTLEMENT_CURRENCY,
          paymentUrl: trial.pendingPaymentUrl || "",
          approvedAt: trial.updatedAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          isExpired,
          isExpiringSoon,
          status: trial.status,
        };
      }),
    ].sort((a, b) => {
      // Sort by: expired first, then expiring soon, then by approval date (newest first)
      if (a.isExpired && !b.isExpired) return -1;
      if (!a.isExpired && b.isExpired) return 1;
      if (a.isExpiringSoon && !b.isExpiringSoon && !a.isExpired && !b.isExpired)
        return -1;
      if (!a.isExpiringSoon && b.isExpiringSoon && !a.isExpired && !b.isExpired)
        return 1;
      return (
        new Date(b.approvedAt).getTime() - new Date(a.approvedAt).getTime()
      );
    });

    return NextResponse.json({
      approvalPayments,
      count: approvalPayments.length,
      expiredCount: approvalPayments.filter((p) => p.isExpired).length,
      expiringSoonCount: approvalPayments.filter(
        (p) => p.isExpiringSoon && !p.isExpired,
      ).length,
      activeCount: approvalPayments.filter(
        (p) => !p.isExpired && !p.isExpiringSoon,
      ).length,
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "dashboard" } },
    );
    console.error("Error fetching approval payments:", error);
    return NextResponse.json(
      {
        error: "An error occurred while fetching approval payments",
        approvalPayments: [],
        count: 0,
      },
      { status: 500 },
    );
  }
}
