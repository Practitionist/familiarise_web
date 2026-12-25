import { AlertCircle, CalendarClock, Clock } from "lucide-react";
import type { TrialStatus } from "@prisma/client";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { getSession } from "@/lib/auth-server";
import prisma from "@/lib/prisma";
import { formatCurrencyAmount } from "@/utils/formatting";
import { payLinkHref } from "@/lib/payments/pay-link-href";
import {
  describeViewerZone,
  formatInViewerZone,
  zoneLabel,
} from "@/lib/time/viewer-zone";

import {
  needsTrialPayLinkRemint,
  remintTrialPayLink,
} from "@/lib/trials/pay-link";

import { BuyerBusyNotice } from "../../components/BuyerBusyNotice";
import { clashesOver } from "@/lib/payments/checkout/buyer-clashes";
import { reportSentryError } from "@/lib/observability/report";
import { TrialPayButton } from "./TrialPayButton";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { trialBookingHref } from "@/lib/explore/plan-selection";
import { TRIAL_LAPSED_REASON } from "@/lib/trials/eligibility";
import { endedTrialCheckout } from "@/lib/trials/ended-checkout";
import { trialOfferFor, trialOfferPlanSelect } from "@/lib/trials/plan-offer";

/**
 * Branded checkout page for a paid trial.
 *
 * LINKED as of from the surfaces that hold a trial id — the learner
 * dashboard's pending-payments widget and the appointment sheet's "Pay now".
 * `Trial.pendingPaymentUrl` still stores the gateway pay-link (the
 * approval email opens it directly), and this page hands off to it; what
 * changed is that the buyer now sees the amount, the duration and the
 * deadline on our own surface before leaving for the gateway.
 *
 * It deliberately does NOT create a payment intent. Unlike the four
 * direct-purchase checkout families, a trial's intent already exists — it was
 * minted when the expert accepted. Re-creating one here would double-charge
 * and would trip the duplicate-payment guard in createApprovalPaymentIntent.
 * This page's job is to authorise the viewer, prove the trial is still payable,
 * and hand off to the gateway.
 */

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Complete your trial booking | Familiarise",
  robots: { index: false, follow: false },
};

/** The state of a trial with nothing to pay; a new trial is offered only when this learner could book one. */
async function endedViewOf(
  trial: {
    id: string;
    status: TrialStatus;
    paymentDueAt: Date | null;
    learnerProfileId: string;
    mentorshipPlan: Parameters<typeof trialOfferFor>[1];
    appointment: { id: string; deletedAt: Date | null } | null;
  },
  viewerExpertProfileId: string | null,
) {
  const overdue =
    trial.status === "AWAITING_PAYMENT" &&
    !!trial.paymentDueAt &&
    trial.paymentDueAt <= new Date();
  const cancelled = trial.status === "CANCELLED";
  const [lapse, offer] = await Promise.all([
    cancelled
      ? prisma.bookingStatusHistory.findFirst({
          where: {
            entity: "TRIAL",
            entityId: trial.id,
            toStatus: "CANCELLED",
            reason: TRIAL_LAPSED_REASON,
          },
          select: { id: true },
        })
      : null,
    cancelled || overdue
      ? trialOfferFor(prisma, trial.mentorshipPlan, {
          learnerProfileId: trial.learnerProfileId,
          expertProfileId: viewerExpertProfileId,
        })
      : null,
  ]);
  return endedTrialCheckout({
    id: trial.id,
    status: trial.status,
    lapsed: overdue || lapse !== null,
    appointmentHref:
      trial.appointment && !trial.appointment.deletedAt
        ? `/dashboard/learner/${trial.learnerProfileId}/appointments/${trial.appointment.id}`
        : null,
    retryHref:
      offer === "open"
        ? trialBookingHref(
            trial.mentorshipPlan.expertProfileId,
            trial.mentorshipPlan.id,
          )
        : null,
  });
}

export default async function TrialCheckoutPage({
  params,
}: {
  params: Promise<{ trialId: string }>;
}) {
  const { trialId } = await params;
  // The trial read is keyed on the URL id and the session read on the cookie —
  // independent, so they run concurrently. The auth check stays after, before
  // any use of either value.
  const [session, trial] = await Promise.all([
    getSession(),
    prisma.trial.findUnique({
      relationLoadStrategy: "join",
      where: { id: trialId },
      select: {
        id: true,
        status: true,
        paymentDueAt: true,
        pendingPaymentUrl: true,
        mentorshipPlanId: true,
        learnerProfileId: true,
        learnerProfile: { select: { userId: true } },
        mentorshipPlan: {
          select: {
            ...trialOfferPlanSelect,
            title: true,
            trialPricePaise: true,
            trialDurationMinutes: true,
            expertProfile: {
              select: {
                ...trialOfferPlanSelect.expertProfile.select,
                user: { select: { name: true } },
              },
            },
          },
        },
        appointment: {
          select: {
            id: true,
            deletedAt: true,
            occurrences: {
              select: { startsAt: true, endsAt: true },
              orderBy: { startsAt: "asc" },
              take: 1,
            },
            // The amount the gateway will actually take. `createApprovalPaymentIntent`
            // froze it onto this row when the expert accepted, and minted the
            // pay-link for exactly that figure — while `MentorshipPlan.trialPricePaise`
            // stays editable underneath. Quoting the plan meant an expert who
            // repriced after accepting turned this page into a number the charge
            // would not honour.
            payments: {
              where: { deletedAt: null },
              orderBy: { createdAt: "asc" },
              take: 1,
              select: { id: true, amountPaise: true },
            },
          },
        },
      },
    }),
  ]);

  if (!session?.user?.id) notFound();

  // 404 rather than 403 for someone else's trial — an existence oracle on a
  // guessable id would leak who is trialling whom.
  if (!trial || trial.learnerProfile.userId !== session.user.id) notFound();

  // #1589 T-P1-02 — the accept path's mint can fail or its persist can be
  // lost; while the pay window is open this read re-mints (reusing a live
  // PENDING intent first) instead of showing "unavailable" until the sweep.
  let chargedPayment = trial.appointment?.payments[0] ?? null;
  if (needsTrialPayLinkRemint(trial)) {
    trial.pendingPaymentUrl = await remintTrialPayLink(trial);
    // The quote must be the row the new link charges against: a re-mint can
    // re-freeze the amount, and the pre-remint read may be stale or empty.
    if (trial.pendingPaymentUrl && trial.appointment) {
      chargedPayment =
        (await prisma.payment.findFirst({
          where: {
            appointmentId: trial.appointment.id,
            userId: session.user.id,
            paymentStatus: "PENDING",
            deletedAt: null,
          },
          orderBy: { createdAt: "desc" },
          select: { id: true, amountPaise: true },
        })) ?? chargedPayment;
    }
  }

  const startsAt = trial.appointment?.occurrences[0]?.startsAt ?? null;
  // Times read in the learner's profile zone, named, as the picker showed them.
  const { zone } = describeViewerZone({
    userTimezone: session.user.timezone ?? null,
  });
  const inViewerZone = (date: Date) =>
    `${formatInViewerZone(date, zone, "EEE, d MMM yyyy, h:mm a")} (${zoneLabel(date, zone)})`;
  // Prefer the frozen charge; fall back to the plan only before a payment
  // exists, where the plan price genuinely IS the quote.
  const amountPaise = Number(
    chargedPayment?.amountPaise ?? trial.mentorshipPlan.trialPricePaise,
  );
  const amountCurrency = SETTLEMENT_CURRENCY;
  // #1775 P-1 — the button lands on our pay page for a Razorpay order id.
  const payHref = payLinkHref({
    paymentId: chargedPayment?.id,
    checkoutUrl: trial.pendingPaymentUrl,
  });
  const isPayable =
    trial.status === "AWAITING_PAYMENT" &&
    Boolean(trial.pendingPaymentUrl) &&
    payHref !== null &&
    (!trial.paymentDueAt || trial.paymentDueAt > new Date());
  // Their other bookings over the held time. The page is shown without them if the read fails.
  const held = trial.appointment?.occurrences[0];
  const clashes =
    isPayable && trial.appointment && held
      ? await clashesOver(
          session.user.id,
          [held],
          [trial.appointment.id],
        ).catch((error: unknown) => {
          reportSentryError(error, {
            subsystem: "checkout",
            op: "buyer-clashes",
          });
          return [];
        })
      : [];
  const ended = isPayable
    ? null
    : await endedViewOf(trial, session.user.expertProfileId ?? null);

  return (
    // Spans both columns of the checkout grid, so the single card sits centred.
    <main className="col-span-full mx-auto w-full max-w-xl px-4 py-16">
      <Card>
        <CardHeader>
          <CardTitle>
            {ended ? ended.title : "Complete your trial booking"}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <div>
            <p className="text-lg font-semibold text-foreground">
              {trial.mentorshipPlan.title} — trial
            </p>
            <p className="text-sm text-muted-foreground">
              with{" "}
              {trial.mentorshipPlan.expertProfile?.user?.name ?? "your expert"}
            </p>
          </div>

          <div className="space-y-2 rounded-xl border border-border bg-muted/50 p-4 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Amount</span>
              <span className="font-semibold text-foreground">
                {formatCurrencyAmount(amountPaise, amountCurrency)}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <Clock className="h-3.5 w-3.5" />
                Duration
              </span>
              <span className="text-foreground">
                {trial.mentorshipPlan.trialDurationMinutes} minutes
              </span>
            </div>
            {startsAt && (
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <CalendarClock className="h-3.5 w-3.5" />
                  Session
                </span>
                <span className="text-foreground">
                  {inViewerZone(startsAt)}
                </span>
              </div>
            )}
          </div>
          <BuyerBusyNotice clashes={clashes} zone={zone} />

          {!ended ? (
            <>
              <TrialPayButton href={payHref!} />
              {trial.paymentDueAt && (
                <p className="text-center text-xs text-muted-foreground">
                  Your slot is held until {inViewerZone(trial.paymentDueAt)}.
                  After that it is released to other learners.
                </p>
              )}
            </>
          ) : (
            <div className="space-y-4">
              <div className="flex gap-3 rounded-xl border border-border bg-muted/50 p-4">
                <AlertCircle className="h-5 w-5 shrink-0 text-muted-foreground" />
                <p className="text-sm text-muted-foreground">{ended.body}</p>
              </div>
              <Button asChild variant="outline" className="w-full">
                <Link href={ended.action.href}>{ended.action.label}</Link>
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
