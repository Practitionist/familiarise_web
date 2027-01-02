"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  buildScheduleModel,
  lengthLabel,
  weekRangeLabel,
  type ScheduleSession,
} from "@/lib/appointments/session-schedule";
import {
  canonicalZone,
  formatInViewerZone,
  zoneSpanLabel,
} from "@/lib/time/viewer-zone";
import { cn } from "@/utils/tailwind";
import {
  FOCUS,
  OUTLINE,
  PRIMARY,
  SUBTITLE,
  TEXT_LINK,
} from "@/components/explore/details/styles";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { useSession } from "@/lib/auth-client";
import { BuyerBusyHint } from "@/app/checkout/plans/components/BuyerBusyHint";
import { NotifyMeButton } from "@/components/booking/NotifyMeButton";
import { WAITLIST_RETURN_PARAM } from "@/lib/booking/interest/waitlist-return";
import { useRefreshOnViewerChange } from "@/hooks/useRefreshOnViewerChange";
import type { BatchCard } from "@/lib/booking/batch-cards";
import {
  buildSessionsFromAppointment,
  type SessionInfo,
} from "@/app/explore/programs/plans/schedule-utils";
import { RefusedSeatNotice } from "@/app/explore/programs/plans/components/RefusedSeatNotice";
import { UnfinishedSeatNotice } from "@/app/explore/programs/plans/components/UnfinishedSeatNotice";
import type { RefusedSeat, UnfinishedSeat } from "@/lib/data/viewer-seats";
import type { TClassPlanDetailsData } from "../types";
import { timeRange } from "@/lib/time/time-range";

type Plan = TClassPlanDetailsData;
type Batch = Plan["classes"][number];

/** #1819 — the batch's enrolment state in one sentence. */
function enrolmentLine(
  card: BatchCard,
  price: (paise: number) => string,
  when: (d: Date) => string,
  scheduled: number,
): string {
  const next = card.nextBatchStartsAt
    ? ` · next batch starts ${when(card.nextBatchStartsAt)}`
    : "";
  if (card.phase === "completed") return "This batch has finished.";
  if (card.phase === "unscheduled") {
    return "Enrolment opens once the dates are set.";
  }
  if (card.isFull) return `Sold out${next}`;
  if (card.enrolment.state === "unscheduled") {
    return "Enrolment opens once every session is scheduled.";
  }
  if (card.enrolment.state !== "open") return `Enrolment closed${next}`;
  const { basePaise, remaining, N, isLateJoin } = card.enrolment;
  // The price covers the plan's N sessions; when fewer are on the calendar
  // yet, say so instead of letting the list below contradict the line.
  const placed =
    scheduled > 0 && scheduled < N ? ` (${scheduled} scheduled so far)` : "";
  return isLateJoin
    ? `Join now for ${price(basePaise)} · ${remaining} of ${N} sessions left${placed}`
    : `Join now for ${price(basePaise)} · all ${N} sessions${placed}`;
}

function seatsLine(card: BatchCard): string {
  if (card.isFull) return "No seats left";
  return card.seatsLeft === 1 ? "1 seat left" : `${card.seatsLeft} seats left`;
}

function SessionRow({
  entry,
  zone,
  showLength,
}: Readonly<{
  entry: ScheduleSession<ScheduleRow>;
  zone: string;
  showLength: boolean;
}>) {
  const { session } = entry;
  const status = session.info.status;
  const details = [
    session.info.makeUp ? "Make-up" : null,
    showLength ? lengthLabel(entry.minutes) : null,
    entry.sharesDay ? "Same day as another session" : null,
  ].filter(Boolean);
  return (
    <li
      className={cn(
        "flex items-center gap-4 border-t-[1.5px] border-page-line py-3.5 last:border-b-[1.5px]",
      )}
    >
      <span className="w-7 shrink-0 font-bold tabular-nums">
        {entry.number}
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-bold">
          {formatInViewerZone(session.startsAt, zone, "EEE d MMM")}
          <span className="ml-2 text-sm font-normal tabular-nums text-zinc-600">
            {timeRange(session.startsAt, session.endsAt, zone)}
          </span>
        </p>
        {details.length > 0 && (
          <p className="text-sm text-zinc-600">{details.join(" · ")}</p>
        )}
      </div>
      {/* Upcoming is the default and says nothing; only a finished or
          running session carries a word. */}
      {status === "Completed" && (
        <span className="whitespace-nowrap text-sm font-bold text-zinc-600">
          Done
        </span>
      )}
      {status === "Happening Now" && (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-sm font-bold text-emerald-800">
          <span aria-hidden className="h-2 w-2 rounded-full bg-emerald-600" />
          Live now
        </span>
      )}
    </li>
  );
}

type ScheduleRow = {
  key: string;
  startsAt: Date;
  endsAt: Date;
  storedNumber: number;
  info: SessionInfo;
};

function BatchSessions({
  batch,
  sessionsPerWeek,
  zone,
  limit = Number.POSITIVE_INFINITY,
}: Readonly<{
  batch: Batch;
  sessionsPerWeek: number;
  zone: string;
  /** How many sessions to list, earliest first. */
  limit?: number;
}>) {
  const sessions = buildSessionsFromAppointment(batch.appointment);
  // The panel's own title already says the dates are to come.
  if (sessions.length === 0) return null;
  const model = buildScheduleModel(
    sessions.map((info) => ({
      key: info.sessionStart.toISOString(),
      startsAt: info.sessionStart,
      endsAt: info.sessionEnd,
      storedNumber: info.sessionNumber,
      info,
    })),
    zone,
    { sessionsPerWeek },
  );
  const row = (entry: ScheduleSession<ScheduleRow>) => (
    <SessionRow
      key={entry.session.key}
      entry={entry}
      zone={zone}
      showLength={model.mixedLengths}
    />
  );
  // One session a week makes every "Week N" heading hold a single row.
  if (sessionsPerWeek <= 1 || !model.multiWeek) {
    return <ul>{model.sessions.slice(0, limit).map(row)}</ul>;
  }
  const lastShown = model.sessions[Math.min(limit, model.sessions.length) - 1];
  return (
    <div className="space-y-4">
      {model.weeks
        .filter((week) => week.firstDay <= lastShown.localDay)
        .map((week) => (
          <section key={week.week} aria-label={`Week ${week.week}`}>
            <h4 className="mb-1 flex flex-wrap items-baseline gap-x-2 text-sm font-bold">
              Week {week.week}
              <span className="font-normal text-zinc-600">
                {weekRangeLabel(week.firstDay, week.lastDay)}
              </span>
              {week.sessions.length === 0 && (
                <span className="font-normal text-zinc-600">
                  · No sessions this week
                </span>
              )}
            </h4>
            {week.sessions.length > 0 && (
              <ul>
                {week.sessions
                  .filter((s) => model.sessions.indexOf(s) < limit)
                  .map(row)}
              </ul>
            )}
          </section>
        ))}
    </div>
  );
}

function BatchPanel({
  plan,
  batch,
  card,
  zone,
  userId,
  enrolledAppointmentIds,
  unfinishedSeats,
  refusedSeats,
  waitingAppointmentIds,
  selected = false,
  onSelect,
}: Readonly<{
  plan: Plan;
  batch: Batch;
  card: BatchCard;
  zone: string;
  userId: string | undefined;
  enrolledAppointmentIds: readonly string[];
  unfinishedSeats?: readonly UnfinishedSeat[];
  refusedSeats?: readonly RefusedSeat[];
  waitingAppointmentIds: readonly string[];
  /** The schedule beside the list shows this batch. */
  selected?: boolean;
  onSelect?: (classId: string) => void;
}>) {
  const { formatBuyerPriceLabel } = useBuyerPrice();
  const checkoutUrl = `/checkout/plans/class/${plan.id}?eventId=${card.classId}`;
  const enrolled =
    !!userId &&
    !!batch.appointment &&
    enrolledAppointmentIds.includes(batch.appointment.id);
  const unfinished =
    userId && !enrolled
      ? unfinishedSeats?.find((s) => s.appointmentId === batch.appointment?.id)
      : undefined;
  // A batch nobody can buy now says why on its own.
  const refusal =
    userId &&
    !enrolled &&
    !unfinished &&
    (card.canEnrol || card.isFull || card.awaitsDates)
      ? refusedSeats?.find((s) => s.appointmentId === batch.appointment?.id)
      : undefined;
  const waiting =
    !!batch.appointment && waitingAppointmentIds.includes(batch.appointment.id);
  // A waiter keeps a way to leave after a seat opens and the card stops reading full.
  const canWait =
    !enrolled &&
    !unfinished &&
    !refusal &&
    !!batch.appointment &&
    (waiting ||
      card.awaitsDates ||
      (plan.waitlistEnabled &&
        card.isFull &&
        card.enrolment.state === "open" &&
        card.phase !== "completed"));
  const mayEnrol = !enrolled && !unfinished && !refusal && card.canEnrol;
  const href = userId
    ? checkoutUrl
    : `/auth/signin?callbackUrl=${encodeURIComponent(checkoutUrl)}`;
  const sessions = buildSessionsFromAppointment(batch.appointment);
  // Back from signing in to this batch's waitlist: show the batch, not the page's top.
  const returned =
    useSearchParams()?.get(WAITLIST_RETURN_PARAM) === card.classId;
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (returned) panelRef.current?.scrollIntoView({ block: "center" });
  }, [returned]);
  const seatOpened =
    returned &&
    !!userId &&
    !enrolled &&
    !unfinished &&
    !waiting &&
    card.canEnrol;
  const past = card.phase === "completed";
  const day = (at: Date) => formatInViewerZone(at, zone, "d MMM");
  return (
    <div
      ref={panelRef}
      className={cn(
        "grid grid-cols-1 items-start gap-x-5 gap-y-2 border-t-[1.5px] border-page-line py-5 md:grid-cols-[auto_minmax(0,1fr)]",
        selected && "rounded-[18px] border-transparent bg-page-soft px-4",
        returned && "outline outline-2 outline-page-deep",
      )}
    >
      {card.startsAt && (
        <p
          aria-hidden="true"
          className="min-w-[1.7em] font-headline text-[clamp(2.75rem,4vw,4.5rem)] font-extrabold leading-none tracking-[-0.05em] md:text-center"
        >
          {formatInViewerZone(card.startsAt, zone, "d")}
          <span className="ml-2 font-sans text-sm font-semibold tracking-normal md:ml-0 md:block">
            {formatInViewerZone(card.startsAt, zone, "MMM yyyy")}
          </span>
        </p>
      )}
      <div
        className={cn("min-w-0 space-y-0.5", !card.startsAt && "md:col-span-2")}
      >
        {seatOpened && (
          <p role="status" className="font-bold">
            A seat is open in this batch now. You can enrol instead of waiting.
          </p>
        )}
        <h3 className="text-lg font-bold">{card.label}</h3>
        {card.startsAt && card.endsAt && (
          <p>
            {day(card.startsAt)} to {day(card.endsAt)}
          </p>
        )}
        <p className="text-sm">
          {enrolmentLine(
            card,
            formatBuyerPriceLabel,
            (d) => formatInViewerZone(d, zone, "EEE d MMM"),
            sessions.length,
          )}
        </p>
        {!past && <p className="text-sm">{seatsLine(card)}</p>}
        {enrolled && <p className="font-bold">You are enrolled</p>}
        {unfinished && (
          <UnfinishedSeatNotice
            seat={unfinished}
            zone={zone}
            className={TEXT_LINK}
          />
        )}
        {refusal && <RefusedSeatNotice reason={refusal.reason} />}
        {/* The chosen batch says it in the join panel. */}
        {userId && mayEnrol && !selected && (
          <div className="pt-2 empty:hidden">
            <BuyerBusyHint
              appointmentType="CLASS"
              planId={plan.id}
              eventId={card.classId}
              zone={zone}
              many
            />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1.5">
          {onSelect &&
            (selected ? (
              <span className="inline-flex min-h-11 items-center font-bold">
                Selected
              </span>
            ) : (
              <button
                type="button"
                onClick={() => onSelect(card.classId)}
                className={cn(OUTLINE, "min-h-11 px-4")}
              >
                Choose this batch
              </button>
            ))}
          {canWait && batch.appointment && (
            <div className="[&_a]:h-auto [&_a]:min-h-11 [&_a]:whitespace-normal [&_button]:h-auto [&_button]:min-h-11 [&_button]:whitespace-normal">
              <NotifyMeButton
                kind="CLASS"
                eventId={card.classId}
                waiting={waiting}
                until={card.awaitsDates ? "dates" : "seat"}
                signedIn={!!userId}
                isFree={plan.pricePaise === 0}
                compact
              />
            </div>
          )}
          {mayEnrol && (
            <Link
              href={href}
              className={onSelect ? TEXT_LINK : cn(PRIMARY, "min-h-11 px-4")}
            >
              Enrol in this batch
            </Link>
          )}
        </div>
        {past && sessions.length > 0 && (
          <div className="pt-3">
            <BatchSessions
              batch={batch}
              sessionsPerWeek={plan.sessionsPerWeek}
              zone={zone}
            />
          </div>
        )}
      </div>
    </div>
  );
}

/** How many sessions the schedule lists before the learner asks for the rest. */
const FIRST_SESSIONS = 4;

/** The chosen batch's sessions, every time in one named zone. */
function WeeklySchedule({
  plan,
  batch,
  zone,
}: Readonly<{ plan: Plan; batch: Batch; zone: string }>) {
  const [all, setAll] = useState(false);
  const sessions = buildSessionsFromAppointment(batch.appointment);
  return (
    <div>
      <h3 className={cn(SUBTITLE, "mb-1")}>Weekly schedule</h3>
      {sessions.length === 0 ? (
        <p className="text-zinc-600">The dates are still to come.</p>
      ) : (
        <p className="mb-3 text-zinc-600" title={canonicalZone(zone)}>
          Times in{" "}
          {zoneSpanLabel(
            sessions.flatMap((session) => [
              session.sessionStart,
              session.sessionEnd,
            ]),
            zone,
          )}
        </p>
      )}
      <BatchSessions
        batch={batch}
        sessionsPerWeek={plan.sessionsPerWeek}
        zone={zone}
        limit={all ? undefined : FIRST_SESSIONS}
      />
      {sessions.length > FIRST_SESSIONS && (
        <button
          type="button"
          aria-expanded={all}
          onClick={() => setAll(!all)}
          className={cn(OUTLINE, FOCUS, "mt-4 w-full")}
        >
          {all
            ? `Show the first ${FIRST_SESSIONS}`
            : `Show all ${sessions.length}`}
        </button>
      )}
    </div>
  );
}

/** The listing's batches, finished ones collapsed, beside the chosen batch's sessions. */
export function BatchSchedule({
  plan,
  cards,
  zone,
  enrolledAppointmentIds,
  unfinishedSeats,
  refusedSeats,
  waitingAppointmentIds,
  viewerUserId,
  selectedId,
  onSelect,
}: Readonly<{
  plan: Plan;
  cards: BatchCard[];
  zone: string;
  enrolledAppointmentIds: readonly string[];
  unfinishedSeats?: readonly UnfinishedSeat[];
  refusedSeats?: readonly RefusedSeat[];
  waitingAppointmentIds: readonly string[];
  viewerUserId: string | null;
  /** The batch whose sessions show; the first current one when the page names none. */
  selectedId?: string;
  onSelect?: (classId: string) => void;
}>) {
  useRefreshOnViewerChange(viewerUserId);
  const { data: session } = useSession();
  const userId = session?.user?.id;
  const byId = new Map(plan.classes.map((c) => [c.id, c]));
  const current = cards.filter((c) => c.phase !== "completed");
  const past = cards.filter((c) => c.phase === "completed");
  const chosenId = selectedId ?? current[0]?.classId;
  const chosen = chosenId ? byId.get(chosenId) : undefined;
  const panel = (card: BatchCard) => {
    const batch = byId.get(card.classId);
    const choosable = card.phase !== "completed" && current.length > 1;
    return batch ? (
      <BatchPanel
        key={card.classId}
        plan={plan}
        batch={batch}
        card={card}
        zone={zone}
        userId={userId}
        enrolledAppointmentIds={enrolledAppointmentIds}
        unfinishedSeats={unfinishedSeats}
        refusedSeats={refusedSeats}
        waitingAppointmentIds={waitingAppointmentIds}
        selected={choosable && card.classId === chosenId}
        onSelect={choosable ? onSelect : undefined}
      />
    ) : null;
  };
  if (cards.length === 0) {
    return <p className="text-zinc-600">Dates to be announced.</p>;
  }
  return (
    <div className="grid gap-x-12 gap-y-8 xl:grid-cols-2 xl:items-start">
      <div>
        {current.map(panel)}
        {past.length > 0 && (
          <details className="border-y-[1.5px] border-page-line">
            <summary
              className={cn(
                "flex min-h-[3.75rem] cursor-pointer items-center text-lg font-bold",
                FOCUS,
              )}
            >
              Past batches ({past.length})
            </summary>
            {past.map(panel)}
          </details>
        )}
      </div>
      {chosen && (
        <WeeklySchedule
          key={chosen.id}
          plan={plan}
          batch={chosen}
          zone={zone}
        />
      )}
    </div>
  );
}
