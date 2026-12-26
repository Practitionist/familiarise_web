import Link from "next/link";
import { formatDistanceStrict } from "date-fns";

import { dayAndTime } from "@/components/dashboard/home/labels";
import type { NeedsRow } from "@/components/dashboard/home/NeedsList";
import { Button } from "@/components/ui/button";
import {
  openProposalTarget,
  type OpenRescheduleProposal,
} from "@/lib/appointments/learner-affordances";
import { isExternalPayHref } from "@/lib/payments/pay-link-href";
import { CONDUCT_REMOVAL_CATEGORY } from "@/lib/support/case-topic";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import type { TLearnerEventsResponse } from "@/types/learner-events";
import { formatCurrencyAmount } from "@/utils/formatting";

import { mentorshipProgress, type ProcessedEvent } from "./event-processor";
import { payTarget, type PendingPayment } from "./PendingPaymentsWidget";

export function withWhom(event: ProcessedEvent): string {
  const collaborators = event.collaborators ?? [];
  if (collaborators.length === 0) return event.expertName;
  if (collaborators.length === 1)
    return `${event.expertName} & ${collaborators[0].name}`;
  return `${event.expertName} + ${collaborators.length} others`;
}

/** "today, 9:00 pm" inside a sentence. */
function inSentence(at: Date, viewer: ViewerZone, now: Date): string {
  return dayAndTime(at, viewer, now).replace(/^(Today|Tomorrow)/, (day) =>
    day.toLowerCase(),
  );
}

function PayAction({
  href,
  external,
  label,
  text = "Pay",
}: Readonly<{
  href: string;
  external: boolean;
  /** The accessible name, which says what is paid. */
  label: string;
  text?: string;
}>) {
  return (
    <Button asChild className="min-h-10">
      {external ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={label}
        >
          {text}
        </a>
      ) : (
        <Link href={href} aria-label={label}>
          {text}
        </Link>
      )}
    </Button>
  );
}

const keeps = (type: string) =>
  type === "webinar" || type === "class" ? "seat" : "time";

interface PayRowsInput {
  payments: PendingPayment[];
  events: ProcessedEvent[];
  basePath: string;
  viewerZone: ViewerZone;
  now: Date;
}

/**
 * One row for each thing still to pay: every pending payment, then any unpaid
 * booking the payments read did not list.
 */
export function payRows({
  payments,
  events,
  basePath,
  viewerZone,
  now,
}: PayRowsInput): NeedsRow[] {
  const unpaid = events.filter((e) => e.needsActionReason === "PAY_NOW");
  const listed = new Set<ProcessedEvent>();
  const billing = `${basePath}/payments?tab=needs-you`;

  const rows = payments.map((payment): NeedsRow => {
    const gateway = payment.source === "gateway_pending";
    const event = unpaid.find((e) =>
      gateway
        ? e.paymentIds.includes(payment.id)
        : e.id === payment.id || e.appointmentId === payment.appointmentId,
    );
    if (event) listed.add(event);
    const amount = formatCurrencyAmount(
      payment.amountPaise,
      payment.currency || "INR",
    );
    const expiresAt = new Date(payment.expiresAt);
    const deadline =
      expiresAt > now
        ? `pay by ${inSentence(expiresAt, viewerZone, now)} (${formatDistanceStrict(expiresAt, now)} left)`
        : "the time to pay has passed";
    const title = gateway
      ? `${amount} is waiting for payment`
      : `Pay ${amount} to keep your ${keeps(payment.type)}`;
    const target = payTarget(payment);
    let actions: NeedsRow["actions"] = (
      <Button disabled className="min-h-10">
        Pay
      </Button>
    );
    if (gateway) {
      // An open gateway order is checked or cancelled from Billing.
      actions = (
        <Button asChild variant="outline" className="min-h-10">
          <Link href={billing} aria-label={`Open billing: ${title}`}>
            Open billing
          </Link>
        </Button>
      );
    } else if (target) {
      actions = <PayAction {...target} label={`Pay: ${title}`} />;
    }
    return {
      key: `pay:${payment.id}`,
      title,
      body: (
        <>
          {payment.title} with {payment.expertName}
          {event?.startsAt &&
            ` · session ${inSentence(event.startsAt, viewerZone, now)}`}
          {" · "}
          <span
            className={
              payment.isExpiringSoon
                ? "text-red-700 dark:text-red-400"
                : undefined
            }
          >
            {deadline}
          </span>
        </>
      ),
      actions,
    };
  });

  for (const event of unpaid) {
    const url = event.pendingPaymentUrl;
    // Without a link or a time there is nothing to act on or to show.
    if (listed.has(event) || (!url && !event.startsAt)) continue;
    const title = `Pay to keep your ${keeps(event.type)}`;
    const open = event.appointmentId
      ? `${basePath}/appointments/${event.appointmentId}`
      : billing;
    rows.push({
      key: `pay:${event.type}-${event.id}`,
      title,
      body: [
        `${event.title} with ${withWhom(event)}`,
        event.startsAt &&
          `session ${inSentence(event.startsAt, viewerZone, now)}`,
      ]
        .filter(Boolean)
        .join(" · "),
      actions: url ? (
        <PayAction
          href={url}
          external={isExternalPayHref(url)}
          label={`Pay now: ${event.title}`}
          text="Pay now"
        />
      ) : (
        <Button asChild variant="outline" className="min-h-10">
          <Link href={open} aria-label={`Open booking: ${event.title}`}>
            Open booking
          </Link>
        </Button>
      ),
    });
  }
  return rows;
}

type WithProposals = {
  id: string;
  rescheduleRequests?: OpenRescheduleProposal[];
};

/** Proposals from the expert that wait on this learner's answer. */
export function proposalsAwaiting(
  eventsData: TLearnerEventsResponse,
  learnerUserId: string | undefined,
) {
  if (!learnerUserId) return [];
  const rows = [
    ...(eventsData.consultations ?? []).map((c) => ({
      appointment: c.appointment as WithProposals | null | undefined,
      title: c.consultationPlan?.title ?? "Consultation",
      counterpartName:
        c.consultationPlan?.expertProfile?.user?.name ?? "Your expert",
    })),
    ...(eventsData.mentorships ?? []).map((s) => ({
      appointment: s.appointment as WithProposals | null | undefined,
      title: s.mentorshipPlan?.title ?? "Mentorship",
      counterpartName:
        s.mentorshipPlan?.expertProfile?.user?.name ?? "Your expert",
    })),
  ];
  return rows.flatMap((row) => {
    const target = openProposalTarget([row.appointment]);
    // The initiator waits; the other side answers (RescheduleProposalCard).
    if (!target || target.proposal.initiatedById === learnerUserId) return [];
    return [
      {
        appointmentId: target.appointmentId,
        title: row.title,
        counterpartName: row.counterpartName,
      },
    ];
  });
}

function hasLiveRenewal(
  renewal:
    | {
        id?: string;
        status?: string;
        deletedAt?: Date | string | null;
      }
    | null
    | undefined,
): boolean {
  if (!renewal?.id || renewal.deletedAt) return false;
  const st = renewal.status?.toUpperCase();
  return st !== "CANCELLED" && st !== "REJECTED" && st !== "EXPIRED";
}

function readMentorshipRenewal(sub: object): {
  id?: string;
  status?: string;
  deletedAt?: Date | string | null;
} | null {
  if (!("renewal" in sub) || !sub.renewal || typeof sub.renewal !== "object") {
    return null;
  }
  const r = sub.renewal;
  const id = "id" in r && typeof r.id === "string" ? r.id : undefined;
  const status =
    "status" in r && typeof r.status === "string" ? r.status : undefined;
  const deletedAt =
    "deletedAt" in r &&
    (typeof r.deletedAt === "string" ||
      r.deletedAt instanceof Date ||
      r.deletedAt === null)
      ? r.deletedAt
      : undefined;
  return { id, status, deletedAt };
}

export function lowSessionMentorships(eventsData: TLearnerEventsResponse) {
  return (eventsData.mentorships ?? []).flatMap((sub) => {
    const status = sub.status.toUpperCase();
    if (status !== "APPROVED" && status !== "COMPLETED") return [];

    if (hasLiveRenewal(readMentorshipRenewal(sub))) return [];

    const planId = sub.mentorshipPlan.id ?? sub.mentorshipPlanId;
    if (!planId) return [];

    // Held sessions only: a voided or parked session is still owed.
    const { total, completed } = mentorshipProgress(sub);
    if (total <= 0) return [];
    const remaining = Math.max(0, total - completed);

    if (remaining > 1) return [];
    const title = sub.mentorshipPlan.title || "Mentorship";
    const expertName =
      sub.mentorshipPlan.expertProfile?.user?.name ?? "your expert";
    return [
      {
        key: `renew-subscription:${sub.id}`,
        severity: "info" as const,
        title:
          remaining === 1
            ? `1 session left in ${title}`
            : `All sessions completed in ${title}`,
        body: `Continue working with ${expertName} by renewing your mentorship.`,
        ctaLabel: "Renew mentorship",
        ctaHref: `/checkout/plans/mentorship/${planId}?renewsMentorshipId=${sub.id}`,
      },
    ];
  });
}

export type SessionCaseRow = {
  id: string;
  category: string | null;
  status: string;
  appointment: { planTitle: string | null } | null;
};

/** Open conduct removal cases: support is reviewing them and wants the learner's side. */
export function openRemovalReviews(rows: SessionCaseRow[] | undefined) {
  return (rows ?? [])
    .filter(
      (c) =>
        c.category === CONDUCT_REMOVAL_CATEGORY &&
        c.status !== "RESOLVED" &&
        c.status !== "CLOSED",
    )
    .map((c) => ({
      caseId: c.id,
      title: c.appointment?.planTitle ?? "Your removed seat",
    }));
}
