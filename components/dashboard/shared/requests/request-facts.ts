/** What a request card says about its time, size and price, as labelled facts. */

import { SUPPORT_NAME } from "@/lib/appointments/move-side";
import { FREE_TRIAL_LABEL } from "@/lib/appointments/trial-labels";
import { proposedSessionsOf } from "@/lib/booking/reschedule-proposals";
import type {
  BookingPresentation,
  MoneyState,
} from "@/lib/dashboard/money-state";
import {
  toStampDate,
  type InboxRowInput,
} from "@/lib/dashboard/requests-inbox-state";
import { timeRange } from "@/lib/time/time-range";
import {
  formatInViewerZone,
  zoneLabel,
  type ViewerZone,
} from "@/lib/time/viewer-zone";
import { formatCurrencyAmount } from "@/utils/formatting";
import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";

export interface RequestFact {
  label: string;
  value: string;
  hint?: string;
}

/** The reschedule open on this booking, whoever asked; null when none is. */
export function openProposal(row: InboxRowInput) {
  return row.proposal?.status === "PENDING_REVIEW" ? row.proposal : null;
}

/** One line, one time, always with its zone: the learner is often in another one. */
export function formatDateTime(
  value: Date | string,
  viewer: ViewerZone,
): string {
  const date = toStampDate(value);
  if (Number.isNaN(date.getTime())) return "Invalid date";
  return `${formatInViewerZone(date, viewer.zone, "EEE d MMM, h:mm a")} ${zoneLabel(date, viewer.zone)}`;
}

/**
 * The ONE money line, always with an amount: the derivation's plan arithmetic
 * when it has one, its own line once money moved, else the plan price in
 * front of its not-due sentence; a free trial says so (QA #1783 case 2).
 */
export function moneyLine(
  row: Pick<InboxRowInput, "kind" | "amountPaise" | "currency">,
  moneyState: Pick<MoneyState, "state" | "line" | "detail">,
): string {
  if (moneyState.detail) return moneyState.detail;
  if (moneyState.state === "FREE") {
    return row.kind === "trial" ? FREE_TRIAL_LABEL : moneyState.line;
  }
  if (moneyState.state === "NOT_DUE" && row.amountPaise !== null) {
    return `${formatCurrencyAmount(row.amountPaise, row.currency)} · ${moneyState.line}`;
  }
  if (row.kind === "trial" && row.amountPaise === null) return FREE_TRIAL_LABEL;
  return moneyState.line;
}

/** "Move: <original> to <proposed>" while a move is open; one zone label when both share it. */
function moveLine(row: InboxRowInput, viewer: ViewerZone): string | null {
  const proposal = openProposal(row);
  const released = row.slots.filter(isReleasedForReschedule);
  if (!proposal || released.length === 0) return null;
  const extra = (n: number) => (n > 0 ? ` +${n} more` : "");
  const from = toStampDate(released[0].startsAt);
  const [to, ...rest] = proposedSessionsOf(proposal.proposedTimes);
  if (!to) {
    return `Move from ${formatDateTime(from, viewer)}${extra(released.length - 1)}`;
  }
  const toDate = toStampDate(to.startsAt);
  const fromZone = zoneLabel(from, viewer.zone);
  const fromText =
    fromZone === zoneLabel(toDate, viewer.zone)
      ? formatInViewerZone(from, viewer.zone, "EEE d MMM, h:mm a")
      : formatDateTime(from, viewer);
  return `Move: ${fromText}${extra(released.length - 1)} to ${formatDateTime(toDate, viewer)}${extra(rest.length)}`;
}

/** Who asked to move the booking, and to what; null when nothing is open. */
export function proposalLine(
  row: InboxRowInput,
  viewer: ViewerZone,
): string | null {
  const proposal = openProposal(row);
  if (!proposal) return null;
  const [first, ...rest] = proposedSessionsOf(proposal.proposedTimes);
  const times = first
    ? `${formatDateTime(first.startsAt, viewer)}${rest.length > 0 ? ` +${rest.length} more` : ""}`
    : null;
  if (proposal.initiatorRole === "EXPERT") {
    return times
      ? `You asked to move this to ${times} · waiting for ${row.requester.name}`
      : "You released this session without times · withdraw it, then propose new times";
  }
  if (proposal.initiatorRole === "OPERATOR") {
    return `${SUPPORT_NAME} asked to move this for ${row.requester.name} · any time works — you pick`;
  }
  return times
    ? `${row.requester.name} asked to move · proposed ${times}`
    : `${row.requester.name} asked to move · any time works — you pick`;
}

const more = (n: number) => (n > 0 ? ` · ${n} more` : "");

/** The sessions sold, and how many of them this card's button places. */
function planFacts(row: InboxRowInput): RequestFact[] {
  if (!row.entitlement) return [];
  const { held, total, cycle } = row.entitlement;
  const facts: RequestFact[] = [
    {
      label: "Sessions",
      value: held > 0 ? `${held} of ${total}` : String(total),
      hint: held > 0 ? "booked so far" : "in the whole plan",
    },
  ];
  // A request waiting on the client leaves the expert nothing to place; a paid plan's next week does.
  const placeable =
    row.kind === "next-cycle" || row.bucket !== "waiting-on-them";
  if (cycle.nextBatch > 0 && placeable) {
    facts.push({
      label: "To set now",
      value: `${cycle.nextBatch} ${cycle.nextBatch === 1 ? "time" : "times"}`,
      hint: `for week ${cycle.ordinal + 1} of ${cycle.count}`,
    });
  }
  return facts;
}

function timeFacts(row: InboxRowInput, viewer: ViewerZone): RequestFact[] {
  const move = moveLine(row, viewer);
  if (row.kind !== "next-cycle" && move)
    return [{ label: "Time", value: move }];
  if (row.entitlement) return planFacts(row);
  const [first, ...rest] = proposedSessionsOf(
    row.slots.filter((s) => s.completionStatus !== "RESCHEDULED"),
  );
  if (first) {
    const start = toStampDate(first.startsAt);
    return [
      {
        label: "Time",
        value: formatInViewerZone(start, viewer.zone, "EEE d MMM"),
        hint: `${timeRange(start, toStampDate(first.endsAt), viewer.zone, { named: true })}${more(rest.length)}`,
      },
    ];
  }
  if (row.kind === "trial" && row.trial) {
    return [
      {
        label: "Length",
        value: `${row.trial.durationMinutes} min`,
        hint: "you pick the time",
      },
    ];
  }
  if (row.schedulingPeriod) {
    const day = (at: Date | string, pattern: string) =>
      formatInViewerZone(toStampDate(at), viewer.zone, pattern);
    return [
      {
        label: "Dates",
        value: `${day(row.schedulingPeriod.start, "d MMM")} – ${day(row.schedulingPeriod.end, "d MMM yyyy")}`,
      },
    ];
  }
  return [{ label: "Time", value: "No time named" }];
}

function moneyFact(
  row: InboxRowInput,
  { bookingState, moneyState }: BookingPresentation,
): RequestFact {
  if (bookingState.state === "REQUESTED" && moneyState.state === "NOT_DUE") {
    const plan = row.presentation.plan;
    if (plan && Number(plan.pricePaise) > 0 && plan.sessions > 1) {
      const price = Number(plan.pricePaise);
      return {
        label: "Price",
        value: formatCurrencyAmount(price, plan.currency),
        hint: `${formatCurrencyAmount(price / plan.sessions, plan.currency)} a session`,
      };
    }
    if (row.amountPaise !== null) {
      return {
        label: "Price",
        value: formatCurrencyAmount(row.amountPaise, row.currency),
        hint: "paid after you approve",
      };
    }
  }
  const [value, ...rest] = moneyLine(row, moneyState).split(" · ");
  return {
    label: "Payment",
    value: value!,
    hint: rest.join(" · ") || undefined,
  };
}

export function requestFacts(
  row: InboxRowInput,
  presentation: BookingPresentation,
  viewer: ViewerZone,
): { facts: RequestFact[]; money: RequestFact } {
  return {
    facts: timeFacts(row, viewer),
    money: moneyFact(row, presentation),
  };
}
