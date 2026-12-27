import type { TrialStatus } from "@prisma/client";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { CancellationPolicyNote } from "@/components/booking/CancellationPolicyNote";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  CheckoutDetailRow,
  CheckoutSection,
  CheckoutSplit,
  CheckoutWhen,
  PayBar,
  PayCard,
  PaymentMethodLine,
  PriceRow,
  PriceTotal,
} from "@/app/checkout/components/CheckoutSplit";
import { getSession } from "@/lib/auth-server";
import prisma from "@/lib/prisma";
import { formatCurrencyAmount } from "@/utils/formatting";
import { payLinkHref } from "@/lib/payments/pay-link-href";
import {
  describeViewerZone,
  formatInViewerZone,
  zoneLabel,
} from "@/lib/time/viewer-zone";
import { timeRange } from "@/lib/time/time-range";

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
              select: {
                id: true,
                amountPaise: true,
                originalAmountPaise: true,
                taxAmountPaise: true,
              },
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
          select: {
            id: true,
            amountPaise: true,
            originalAmountPaise: true,
            taxAmountPaise: true,
          },
        })) ?? chargedPayment;
    }
  }

  const startsAt = trial.appointment?.occurrences[0]?.startsAt ?? null;
  // Times read in the learner's profile zone, named, as the picker showed them.
  const viewer = describeViewerZone({
    userTimezone: session.user.timezone ?? null,
  });
  const { zone } = viewer;
  const inViewerZone = (date: Date) =>
    `${formatInViewerZone(date, zone, "EEE, d MMM yyyy, h:mm a")} (${zoneLabel(date, zone)})`;
  // Prefer the frozen charge; fall back to the plan only before a payment
  // exists, where the plan price genuinely IS the quote.
  const amountPaise = Number(
    chargedPayment?.amountPaise ?? trial.mentorshipPlan.trialPricePaise,
  );
  const money = (paise: number) =>
    formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);
  // Price and GST are shown apart only when the two rows add up to the charge.
  const price = Number(chargedPayment?.originalAmountPaise ?? 0);
  const tax = Number(chargedPayment?.taxAmountPaise ?? 0);
  const itemised = tax > 0 && price + tax === amountPaise;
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

  const expert = trial.mentorshipPlan.expertProfile;
  const expertName = expert?.user?.name ?? "your expert";
  const title = `${trial.mentorshipPlan.title} — trial`;
  const priceRows = (
    <>
      <h2 className="font-semibold">Trial pricing</h2>
      {itemised && (
        <div className="grid gap-2">
          <PriceRow label="Trial session">{money(price)}</PriceRow>
          <PriceRow label="GST">{money(tax)}</PriceRow>
        </div>
      )}
      <PriceTotal>{money(amountPaise)}</PriceTotal>
    </>
  );

  return (
    <CheckoutSplit
      back={{ href: "/dashboard", label: "Your dashboard" }}
      aside={
        ended ? (
          <div className="m-6 grid content-start gap-4 rounded-xl border border-border bg-card p-6 shadow-sm lg:m-0">
            <h1 className="text-xl font-semibold">{ended.title}</h1>
            <p className="text-muted-foreground">{ended.body}</p>
            <Button asChild className="min-h-11">
              <Link href={ended.action.href}>{ended.action.label}</Link>
            </Button>
          </div>
        ) : (
          <PayCard
            label="Trial pricing"
            footer={
              <>
                <PaymentMethodLine />
                <PayBar total={money(amountPaise)}>
                  <TrialPayButton href={payHref!} />
                </PayBar>
              </>
            }
          >
            {priceRows}
            <CancellationPolicyNote
              eventKind="individual"
              eventStartsAt={startsAt}
              funding={{ kind: "gateway" }}
              viewerZone={viewer}
              className="border-t border-border pt-4"
            />
            {trial.paymentDueAt && (
              <p className="text-sm text-muted-foreground">
                Your slot is held until {inViewerZone(trial.paymentDueAt)}.
                After that it is released to other learners.
              </p>
            )}
          </PayCard>
        )
      }
    >
      <CheckoutSection>
        <div className="flex items-start justify-between gap-4">
          <div className="flex shrink-0 items-center gap-4">
            <Avatar className="h-12 w-12 shrink-0 border">
              <AvatarFallback>
                {expertName.charAt(0).toUpperCase()}
              </AvatarFallback>
            </Avatar>
            <div className="min-w-0 break-words font-semibold">
              {expertName}
            </div>
          </div>
          <div className="min-w-0 break-words text-right">
            <div className="font-semibold">Trial</div>
            {ended ? (
              <p className="text-sm text-muted-foreground">{title}</p>
            ) : (
              <h1 className="text-sm text-muted-foreground">{title}</h1>
            )}
          </div>
        </div>
      </CheckoutSection>
      <CheckoutSection title="Trial details" label="Trial details">
        {startsAt && (
          <CheckoutWhen
            label="Date and time"
            value={formatInViewerZone(startsAt, zone, "EEEE, d MMMM yyyy")}
            detail={
              held
                ? timeRange(held.startsAt, held.endsAt, zone, { named: true })
                : `${formatInViewerZone(startsAt, zone, "h:mm a")} (${zoneLabel(startsAt, zone)})`
            }
          />
        )}
        <CheckoutDetailRow label="Duration">
          {trial.mentorshipPlan.trialDurationMinutes} minutes
        </CheckoutDetailRow>
        <BuyerBusyNotice clashes={clashes} zone={zone} />
      </CheckoutSection>
    </CheckoutSplit>
  );
}
