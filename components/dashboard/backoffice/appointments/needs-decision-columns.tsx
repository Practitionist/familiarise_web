"use client";

import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import type { ConfirmSession } from "@/components/dashboard/backoffice/money/ConfirmOutcomeDialog";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import type { NeedsHumanItem } from "@/lib/backoffice/needs-human-queue";
import { formatPerson } from "@/lib/backoffice/person";
import {
  isNegativeMoneyOutcome,
  type NegativeMoneyOutcome,
} from "@/lib/booking/misses";
import { reportEffect } from "@/lib/booking/outcome-reports";
import { SESSION_OUTCOME_LABEL } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import {
  formatOperatorInstant,
  operatorEndKind,
} from "@/lib/time/operator-zone";
import { humanizeEnum } from "@/lib/ui/tone";

export type ConfirmTarget = {
  id: string;
  outcome: NegativeMoneyOutcome;
  session: ConfirmSession;
};

/** What a row's buttons open; the tab owns the dialogs. */
export interface QueueActions {
  onSetOutcome: (s: NeedsHumanItem) => void;
  onReread: (s: NeedsHumanItem) => void;
  onConfirm: (target: ConfirmTarget) => void;
}

function whyParked(s: NeedsHumanItem): string {
  if (s.endedReason === "maintenance") return "Cut by maintenance";
  return s.outcome ? SESSION_OUTCOME_LABEL[s.outcome] : "Not decided";
}

/** The row's own words for its session, so the dialog names what the operator clicked. */
function confirmSessionOf(s: NeedsHumanItem): ConfirmSession {
  return {
    title: s.booking.title || "Booking",
    expert: formatPerson(s.booking.expert).primary,
    learner: s.booking.attendeeLabel ?? formatPerson(s.booking.learner).primary,
    startsAt: s.startsAt,
    bookingType: s.booking.type,
    proposal:
      s.completionStatus === "UNVERIFIED" && s.outcome === "HOST_ABSENT",
  };
}

/** The session a button acts on, for its accessible name. */
const sessionName = (s: NeedsHumanItem) =>
  `${s.booking.title || "booking"}, ${formatOperatorInstant(s.startsAt)}`;

// One line in the table; a phone card wraps the time rather than clip it.
const NOWRAP = "md:whitespace-nowrap";
const CAP = "min-w-0 max-w-[11rem]";

/** Offered only for a negative verdict nobody has confirmed yet. */
function ConfirmButton({
  s,
  onConfirm,
}: Readonly<{
  s: NeedsHumanItem;
  onConfirm: (target: ConfirmTarget) => void;
}>) {
  const { outcome } = s;
  if (!s.canConfirm || !isNegativeMoneyOutcome(outcome)) return null;
  return (
    <Button
      size="sm"
      variant="ghost"
      className="max-w-full"
      aria-label={`Confirm outcome for ${sessionName(s)}`}
      onClick={() =>
        onConfirm({ id: s.id, outcome, session: confirmSessionOf(s) })
      }
    >
      Confirm outcome
    </Button>
  );
}

/** One badge per kind of report, linking to the first case filed; a dispute wins the wording of the row. */
function ReportBadges({ s }: Readonly<{ s: NeedsHumanItem }>) {
  const { basePath } = useBackofficeCapability();
  const { outcome } = s;
  if (!isNegativeMoneyOutcome(outcome)) return null;
  const dispute = s.reports.find(
    (r) => reportEffect(outcome, r.reason) === "dispute",
  );
  const agree = s.reports.find(
    (r) => reportEffect(outcome, r.reason) === "agree",
  );
  const badges = [
    dispute && {
      caseId: dispute.caseId,
      label:
        dispute.side === "HOST"
          ? "Disputed by the expert"
          : "Disputed by the learner",
      tone: "warning" as const,
    },
    agree && {
      caseId: agree.caseId,
      label: "Learner agrees",
      tone: "info" as const,
    },
  ].filter((b) => !!b);
  if (badges.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {badges.map((b) => (
        <Link
          key={b.caseId}
          href={`${basePath}/support/c_${b.caseId}`}
          className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <StatusBadge label={b.label} tone={b.tone} />
        </Link>
      ))}
    </div>
  );
}

function bookingCell(s: NeedsHumanItem) {
  return (
    <span className={`block ${CAP}`}>
      <span className="block truncate font-medium">
        {s.booking.title || "Booking"}
      </span>
      <span className="block text-xs font-normal text-muted-foreground">
        {humanizeEnum(s.booking.type)}
        {s.booking.removed ? " · Removed" : ""}
      </span>
    </span>
  );
}

function peopleCell(s: NeedsHumanItem) {
  return (
    <div className={`${CAP} space-y-2`}>
      <PersonCell person={s.booking.expert} />
      {s.booking.attendeeLabel ? (
        <p className="text-sm text-muted-foreground">
          {s.booking.attendeeLabel}
        </p>
      ) : (
        <PersonCell person={s.booking.learner} />
      )}
    </div>
  );
}

function sessionCell(s: NeedsHumanItem) {
  return (
    <div className="text-sm">
      <OperatorTime value={s.startsAt} kind="date" className={NOWRAP} />
      <p className={`text-xs text-muted-foreground ${NOWRAP}`}>
        <OperatorTime value={s.startsAt} kind="time" /> to{" "}
        <OperatorTime
          value={s.endsAt}
          kind={operatorEndKind(s.startsAt, s.endsAt)}
        />
      </p>
    </div>
  );
}

// The sort puts a session with no verdict yet last, so its cell shows none.
function waitingCell(s: NeedsHumanItem) {
  return (
    <div className="space-y-1 text-sm">
      <OperatorTime value={s.outcomeAt} kind="date" className={NOWRAP} />
      {s.outcomeAt && (
        <p className={`text-xs text-muted-foreground ${NOWRAP}`}>
          <OperatorTime value={s.outcomeAt} kind="time" />
        </p>
      )}
      {s.aged && (
        <span title="Its booking's settlement is on hold until this is decided.">
          <StatusBadge label="Over 7 days" tone="warning" />
        </span>
      )}
    </div>
  );
}

function outcomeCell(s: NeedsHumanItem) {
  return (
    <div className={`${CAP} space-y-1 text-sm`}>
      <p>{whyParked(s)}</p>
      <ReportBadges s={s} />
      <p className="text-xs text-muted-foreground">
        {s.lostMinutes ? `${s.lostMinutes} min lost` : "No minutes lost"}
      </p>
    </div>
  );
}

/** The decisions a parked session takes: set its outcome, re-check who attended, or confirm the verdict as it stands. */
function DecisionButtons({
  s,
  actions,
}: Readonly<{ s: NeedsHumanItem; actions: QueueActions }>) {
  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        size="sm"
        variant="outline"
        className="max-w-full"
        aria-label={`Set outcome for ${sessionName(s)}`}
        onClick={() => actions.onSetOutcome(s)}
      >
        Set outcome
      </Button>
      {s.canRereadAttendance && (
        <Button
          size="sm"
          variant="ghost"
          className="max-w-full"
          aria-label={`Re-check attendance for ${sessionName(s)}`}
          onClick={() => actions.onReread(s)}
        >
          Re-check attendance
        </Button>
      )}
      <ConfirmButton s={s} onConfirm={actions.onConfirm} />
    </div>
  );
}

/** Stacked cells keep the table inside the page at 1440 px; each row's decisions sit in its last cell. */
export function queueColumns(
  actions: QueueActions,
): ResponsiveColumn<NeedsHumanItem>[] {
  return [
    { key: "booking", header: "Booking", primary: true, cell: bookingCell },
    { key: "people", header: "Expert / learner", cell: peopleCell },
    { key: "startsAt", header: "Session", sortable: true, cell: sessionCell },
    {
      key: "outcomeAt",
      header: "Waiting since",
      sortable: true,
      cell: waitingCell,
    },
    {
      key: "lostMinutes",
      // Sorts by the minutes lost, which the cell's second line shows.
      header: "Outcome · minutes lost",
      sortable: true,
      cell: outcomeCell,
    },
    {
      key: "decide",
      header: "Decide",
      cell: (s) => <DecisionButtons s={s} actions={actions} />,
    },
  ];
}
