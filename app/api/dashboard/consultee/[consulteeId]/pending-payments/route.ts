import { PROFILE_WITH_USER_SELECT } from "@/lib/booking/list-selects";
import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { scopeToWhereOrgId } from "@/lib/api/scope/parse";
import { AppointmentStatus, TrialStatus } from "@prisma/client";
import {
  APPROVAL_PAYMENT_EXPIRATION_MS,
  APPROVAL_PAYMENT_REMINDER_MS,
} from "@/lib/payments/constants";
import {
  requireApiAuth,
  isPrivileged,
  forbiddenResponse,
} from "@/lib/auth-helpers";
import { readLapsedPayLinks } from "@/lib/data/lapsed-pay-links";
import { readConsulteeFailedRefunds } from "@/lib/data/consultee-payments";
import { payLinkHref, payablePaymentId } from "@/lib/payments/pay-link-href";
import { returnsToBalanceOnBuyerCancel } from "@/lib/referrals/service";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

/**
 * GET /api/dashboard/consultee/[consulteeId]/pending-payments
 * Fetch pending payments for this consultee from two sources:
 * 1. Consultations/subscriptions with APPROVED_PENDING_PAYMENT status and trials awaiting payment
 * 2. Payment records with paymentStatus PENDING (checkout initiated, awaiting gateway confirmation),
 *    unless source 1 already lists their booking
 * Alongside, `lapsedPayLinks`: requests whose pay-link lapsed in the last 7 d (#1675),
 * and `failedRefunds`: recent refunds the gateway rejected (#1527 Needs you).
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ consulteeId: string }> },
) {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  try {
    const { consulteeId } = await params;

    if (
      !isPrivileged(session.user.role) &&
      session.user.learnerProfileId !== consulteeId
    ) {
      return forbiddenResponse("You can only access your own pending payments");
    }

    // Fetch consultee profile to get their userId
    const learnerProfile = await prisma.learnerProfile.findUnique({
      where: { id: consulteeId },
      select: { id: true, userId: true },
    });

    if (!learnerProfile) {
      return NextResponse.json(
        { error: "Consultee profile not found" },
        { status: 404 },
      );
    }

    // #1182 — what an unpaid item QUOTES is the amount frozen onto its
    // Payment row when the pay-link was minted, never the plan's live price
    // (a consultant repricing after acceptance must not move the number the
    // gateway will charge). Newest live payment per appointment — a re-mint
    // (expired/failed order replaced, #1181 reuse semantics) freezes the
    // CURRENT quote onto a newer row, so the newest is the operative charge.
    // Falls back to the plan only before any payment exists, where the plan
    // price genuinely is the quote.
    const frozenPaymentSelect = {
      where: { deletedAt: null },
      orderBy: { createdAt: "desc" as const },
      take: 1,
      // #1703 D2 — the minted row's own deadline, when it exists.
      select: {
        id: true,
        paymentStatus: true,
        amountPaise: true,
        expiresAt: true,
      },
    } as const;

    const planInclude = {
      select: {
        title: true,
        expertProfile: {
          select: {
            user: { select: { name: true } },
          },
        },
      },
    } as const;

    // Fetch all four data sources in parallel
    //
    // #1166 ORG-4 — personal surface: sources 1-3 pin the personal scope
    // (ADR 19; same personal filter as the payments route). Org-funded
    // checkouts settle on the org side and never owe the learner a payment.
    // Trials (source 4) stay unpinned: org tags on trials are attribution
    // only, and a paid trial always charges the consultee.
    //
    // #674 defect 13 — the pin is projected from the shared Scope vocabulary
    // rather than written out four times as a literal.
    const personalOrgPin = scopeToWhereOrgId({ kind: "personal" });
    const [
      pendingConsultations,
      pendingSubscriptions,
      pendingGatewayPayments,
      pendingTrials,
      lapsedPayLinks,
      failedRefunds,
    ] = await Promise.all([
      // Source 1: Consultations with APPROVED_PENDING_PAYMENT status
      prisma.consultation.findMany({
        relationLoadStrategy: "join",
        where: {
          requestedById: consulteeId,
          status: AppointmentStatus.APPROVED_PENDING_PAYMENT,
          appointment: { is: personalOrgPin },
        },
        select: {
          id: true,
          updatedAt: true,
          pendingPaymentUrl: true,
          consultationPlan: {
            select: {
              title: true,
              pricePaise: true,
              expertProfile: PROFILE_WITH_USER_SELECT,
            },
          },
          // Cancel affordance keys on the Appointment record id
          // (POST /api/appointments/[appointmentId]/cancel); the frozen
          // charge rides the same appointment (#1182).
          appointment: { select: { id: true, payments: frozenPaymentSelect } },
        },
        orderBy: { updatedAt: "desc" },
      }),

      // Source 2: Subscriptions with APPROVED_PENDING_PAYMENT status
      prisma.mentorship.findMany({
        relationLoadStrategy: "join",
        where: {
          requestedById: consulteeId,
          status: AppointmentStatus.APPROVED_PENDING_PAYMENT,
          appointment: personalOrgPin,
        },
        select: {
          id: true,
          updatedAt: true,
          pendingPaymentUrl: true,
          mentorshipPlan: {
            select: {
              title: true,
              pricePaise: true,
              expertProfile: PROFILE_WITH_USER_SELECT,
            },
          },
          // Any one appointment id suffices — the cancel route resolves
          // the parent subscription from it and transitions the whole row.
          // Ordered like the mint's pick (#1181) so take: 1 lands on the
          // appointment the pay-link anchored to, which carries the frozen
          // charge (#1182). The `where` above pins the wrapper to PERSONAL
          // (matching this surface's organizationId: null filter). #1554 —
          // one wrapper per subscription.
          appointment: {
            select: { id: true, payments: frozenPaymentSelect },
          },
        },
        orderBy: { updatedAt: "desc" },
      }),

      // Source 3: Payment records with PENDING gateway status (non-expired only)
      prisma.payment.findMany({
        relationLoadStrategy: "join",
        where: {
          userId: learnerProfile.userId,
          paymentStatus: "PENDING",
          ...personalOrgPin,
          OR: [
            // Has explicit expiresAt that's still in the future
            { expiresAt: { gt: new Date() } },
            // No expiresAt but created within last 30 min (default checkout window)
            {
              expiresAt: null,
              createdAt: { gt: new Date(Date.now() - 30 * 60 * 1000) },
            },
          ],
        },
        select: {
          id: true,
          appointmentId: true,
          amountPaise: true,
          expiresAt: true,
          createdAt: true,
          creditUsages: {
            select: {
              amountPaise: true,
              credit: {
                select: { state: true, expiresAt: true, reversedAt: true },
              },
            },
          },
          appointment: {
            select: {
              appointmentType: true,
              consultation: {
                select: { consultationPlan: planInclude },
              },
              mentorship: {
                select: { mentorshipPlan: planInclude },
              },
              webinar: {
                select: { webinarPlan: planInclude },
              },
              class: {
                select: { classPlan: planInclude },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),

      // Source 4: Paid trials the consultant accepted but the learner hasn't
      // paid for yet. Unlike the sources above these carry a real deadline
      // (paymentDueAt) rather than an assumed pay-link window.
      prisma.trial.findMany({
        relationLoadStrategy: "join",
        where: {
          learnerProfileId: consulteeId,
          status: TrialStatus.AWAITING_PAYMENT,
        },
        select: {
          id: true,
          updatedAt: true,
          paymentDueAt: true,
          pendingPaymentUrl: true,
          mentorshipPlan: {
            select: {
              title: true,
              trialPricePaise: true,
              expertProfile: PROFILE_WITH_USER_SELECT,
            },
          },
          appointment: { select: { id: true } },
          // A paid trial owns its Payment directly (Trial.paymentId);
          // it holds the frozen charge the same way (#1182). Free trials
          // have none and keep quoting the plan's trial price.
          payment: { select: { amountPaise: true } },
        },
        orderBy: { updatedAt: "desc" },
      }),

      // #1675 — the rows the D2 filter below drops once the link lapses,
      // shown as "expired, request again" instead of vanishing. Informational:
      // a failure here must never hide a payable link or the cancel action.
      readLapsedPayLinks(consulteeId).catch((err: unknown) => {
        Sentry.captureException(err, {
          tags: { subsystem: "dashboard", op: "lapsed-pay-links" },
        });
        return [];
      }),
      // Same posture as the lapsed rows: informational, never blocking.
      readConsulteeFailedRefunds(learnerProfile.userId).catch(
        (err: unknown) => {
          Sentry.captureException(err, {
            tags: { subsystem: "dashboard", op: "failed-refunds" },
          });
          return [];
        },
      ),
    ]);

    // Transform approval-pending consultations
    const approvalPendingItems = [
      ...pendingConsultations.map((consultation) => {
        // #1182 — frozen charge first; the plan is only the pre-mint quote.
        const frozen = consultation.appointment?.payments[0];
        const expiresAt =
          frozen?.expiresAt ??
          new Date(
            consultation.updatedAt.getTime() + APPROVAL_PAYMENT_EXPIRATION_MS,
          );
        const isExpiringSoon =
          expiresAt.getTime() - Date.now() < APPROVAL_PAYMENT_REMINDER_MS;

        return {
          id: consultation.id,
          appointmentId: consultation.appointment?.id ?? null,
          type: "consultation" as const,
          title: consultation.consultationPlan?.title || "Consultation",
          consultantName:
            consultation.consultationPlan?.expertProfile?.user?.name ||
            "Consultant",
          amountPaise:
            frozen?.amountPaise ??
            (consultation.consultationPlan?.pricePaise || 0),
          currency: SETTLEMENT_CURRENCY,
          // #1775 P-1 — an order id resolves to our pay page.
          paymentUrl:
            payLinkHref({
              paymentId: payablePaymentId(consultation.appointment?.payments),
              checkoutUrl: consultation.pendingPaymentUrl,
            }) ?? "",
          approvedAt: consultation.updatedAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          isExpiringSoon,
          source: "approval_pending" as const,
        };
      }),
      ...pendingSubscriptions.map((subscription) => {
        // #1182 — frozen charge first; the plan is only the pre-mint quote.
        const frozen = subscription.appointment?.payments[0];
        const expiresAt =
          frozen?.expiresAt ??
          new Date(
            subscription.updatedAt.getTime() + APPROVAL_PAYMENT_EXPIRATION_MS,
          );
        const isExpiringSoon =
          expiresAt.getTime() - Date.now() < APPROVAL_PAYMENT_REMINDER_MS;

        return {
          id: subscription.id,
          appointmentId: subscription.appointment?.id ?? null,
          type: "subscription" as const,
          title: subscription.mentorshipPlan?.title || "Subscription",
          consultantName:
            subscription.mentorshipPlan?.expertProfile?.user?.name ||
            "Consultant",
          amountPaise:
            frozen?.amountPaise ??
            (subscription.mentorshipPlan?.pricePaise || 0),
          currency: SETTLEMENT_CURRENCY,
          paymentUrl:
            payLinkHref({
              paymentId: payablePaymentId(subscription.appointment?.payments),
              checkoutUrl: subscription.pendingPaymentUrl,
            }) ?? "",
          approvedAt: subscription.updatedAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          isExpiringSoon,
          source: "approval_pending" as const,
        };
      }),
      ...pendingTrials.map((trial) => {
        // Real deadline, not the window assumed above — a trial's slot may
        // be sooner than that, in which case paymentDueAt is clamped to it.
        const expiresAt = trial.paymentDueAt ?? trial.updatedAt;
        const isExpiringSoon =
          expiresAt.getTime() - Date.now() < 24 * 60 * 60 * 1000;
        // #1182 — frozen charge first; the plan's trial price is only the
        // pre-mint quote (and the whole quote for free trials, which never
        // mint one).
        const frozen = trial.payment;

        return {
          id: trial.id,
          appointmentId: trial.appointment?.id ?? null,
          type: "trial" as const,
          title: `${trial.mentorshipPlan?.title ?? "Trial"} — trial`,
          consultantName:
            trial.mentorshipPlan?.expertProfile?.user?.name || "Consultant",
          amountPaise:
            frozen?.amountPaise ??
            Number(trial.mentorshipPlan?.trialPricePaise ?? 0),
          currency: SETTLEMENT_CURRENCY,
          paymentUrl: trial.pendingPaymentUrl || "",
          approvedAt: trial.updatedAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          isExpiringSoon,
          source: "approval_pending" as const,
        };
      }),
    ];

    // #1703 D2 — a lapsed link is not payable; the sweep voids the row on the
    // same deadline, so drop it here rather than offer a dead paymentUrl.
    const now = Date.now();
    const payableApprovalItems = approvalPendingItems.filter(
      (item) => new Date(item.expiresAt).getTime() > now,
    );

    // The approval item is the one entry of its booking: it has the pay link and the
    // booking's own cancel, and its order never holds referral credit.
    const approvalAppointments = new Set(
      payableApprovalItems.map((item) => item.appointmentId),
    );
    const openCheckouts = pendingGatewayPayments.filter(
      (payment) =>
        !payment.appointmentId ||
        !approvalAppointments.has(payment.appointmentId),
    );

    // Transform gateway-pending payments
    const readAt = new Date();
    const gatewayPendingItems = openCheckouts.map((payment) => {
      const apt = payment.appointment;
      const planTitle =
        apt?.consultation?.consultationPlan?.title ??
        apt?.mentorship?.mentorshipPlan?.title ??
        apt?.webinar?.webinarPlan?.title ??
        apt?.class?.classPlan?.title ??
        "Payment";
      const consultantName =
        apt?.consultation?.consultationPlan?.expertProfile?.user?.name ??
        apt?.mentorship?.mentorshipPlan?.expertProfile?.user?.name ??
        apt?.webinar?.webinarPlan?.expertProfile?.user?.name ??
        apt?.class?.classPlan?.expertProfile?.user?.name ??
        "Consultant";
      // The wire label keeps "subscription" for a MENTORSHIP booking.
      const type =
        apt?.appointmentType === "MENTORSHIP"
          ? ("subscription" as const)
          : (apt?.appointmentType?.toLowerCase() as
              "consultation" | "webinar" | "class" | undefined) ||
            "consultation";

      // Gateway-pending payments expire based on expiresAt or default to 30 min from creation
      const expiresAt =
        payment.expiresAt ||
        new Date(payment.createdAt.getTime() + 30 * 60 * 1000);
      const isExpiringSoon = expiresAt.getTime() - Date.now() < 10 * 60 * 1000; // < 10 min

      return {
        id: payment.id,
        type,
        title: planTitle,
        consultantName,
        amountPaise: payment.amountPaise,
        currency: SETTLEMENT_CURRENCY,
        referralCreditPaise: payment.creditUsages
          .filter((u) => returnsToBalanceOnBuyerCancel(u.credit, readAt))
          .reduce((sum, u) => sum + Number(u.amountPaise), 0),
        paymentUrl: "",
        approvedAt: payment.createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        isExpiringSoon,
        source: "gateway_pending" as const,
      };
    });

    // Merge and sort: expiring soon first, then by date (newest first)
    const pendingPayments = [
      ...payableApprovalItems,
      ...gatewayPendingItems,
    ].sort((a, b) => {
      if (a.isExpiringSoon && !b.isExpiringSoon) return -1;
      if (!a.isExpiringSoon && b.isExpiringSoon) return 1;
      return (
        new Date(b.approvedAt).getTime() - new Date(a.approvedAt).getTime()
      );
    });

    return NextResponse.json(
      {
        pendingPayments,
        count: pendingPayments.length,
        lapsedPayLinks,
        failedRefunds,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "dashboard" } },
    );
    console.error("Error fetching pending payments:", error);
    return NextResponse.json(
      {
        error: "An error occurred while fetching pending payments",
        pendingPayments: [],
        count: 0,
        lapsedPayLinks: [],
        failedRefunds: [],
      },
      { status: 500 },
    );
  }
}
