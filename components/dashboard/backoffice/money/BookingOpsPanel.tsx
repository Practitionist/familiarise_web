"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import type { BookingOpsView } from "@/lib/backoffice/booking-ops-types";
import {
  paymentStatusBadge,
  SESSION_OUTCOME_LABEL,
  slotStatusBadge,
} from "@/lib/labels/session-labels";
import { RESCHEDULE_LEAD_TIME_MS } from "@/lib/booking/lead-time";
import { OperatorTime } from "@/lib/time/operator-time";
import { operatorEndKind } from "@/lib/time/operator-zone";
import { formatCurrencyAmount } from "@/utils/formatting";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { BookingDocumentsOps } from "./BookingDocumentsOps";
import { DoorDialog, type Door } from "./DoorDialog";
import { expireUnbookedPlanDoor } from "./settlement-doors";
import { PlatformCancelDoor } from "./PlatformCancelDoor";
import { seatLiftDoor } from "./seat-lift-door";
import { SetOutcomeDialog } from "./SetOutcomeDialog";

type Session = BookingOpsView["sessions"][number];

// The set-outcome door overturns only a session the sweep already decided.
const DECIDED = new Set(["COMPLETED", "UNVERIFIED", "VOIDED"]);
// The reschedule door releases only a session that still holds a future time.
const RESCHEDULABLE = new Set(["SCHEDULED"]);

const REMOVAL_WORDS = {
  ORGANISER: "removed by the organiser",
  CONDUCT: "removed for conduct",
  LEGACY: "left with no recorded leave",
} as const;

const RESCHEDULE_COPY =
  "This only releases the time: the expert places the new time, and both parties are notified. If no new time is placed within 72 hours, or before the session if that is sooner, the original time is put back where it is still free. Nothing is refunded now, and a session within 24 hours cannot be moved.";

/** Why a kind has no release here, and who moves it instead. */
const NO_RELEASE: Partial<Record<BookingOpsView["type"], string>> = {
  TRIAL:
    "This trial can't be released from here: only its expert or learner can move it.",
  CLASS:
    "This class can't be released from here: its host moves it, and everyone is told.",
  WEBINAR:
    "This webinar can't be released from here: its host moves it, and everyone is told.",
  EXTRA_SESSION: "This extra session can't be released from here.",
};

/**
 * A booking's actions, by type. Every booking lists its sessions with their
 * outcome and its one payment block, and can be cancelled whole; a consultation
 * or a mentorship's session can be released for rescheduling. Admin alone gets the refund link and a mentorship's
 * expire-and-refund action. A class's series actions are on the series page.
 */
export function BookingOpsPanel({
  appointmentId,
  onChanged,
}: Readonly<{
  appointmentId: string;
  /** Called when the booking is read again after an action, so the page around the panel can follow. */
  onChanged?: () => void;
}>) {
  const { can, basePath } = useBackofficeCapability();
  const [target, setTarget] = useState<Session | null>(null);
  const [door, setDoor] = useState<Door | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const ops = useQuery({
    queryKey: ["booking-ops", appointmentId],
    queryFn: async () => {
      const res = await fetch(`/api/staff/appointments/${appointmentId}/ops`);
      if (!res.ok) throw new Error("Failed to load");
      return (await res.json()) as BookingOpsView;
    },
    staleTime: 10_000,
  });
  const { dataUpdatedAt } = ops;
  const readAt = useRef(0);
  useEffect(() => {
    const before = readAt.current;
    readAt.current = dataUpdatedAt;
    if (before !== 0 && dataUpdatedAt !== before) onChanged?.();
  }, [dataUpdatedAt, onChanged]);
  const v = ops.data;
  if (!v) {
    return (
      <p className="text-sm text-muted-foreground">
        {ops.isError ? "The actions could not be loaded." : "Loading actions…"}
      </p>
    );
  }
  const now = Date.now();
  const rescheduleUrl = `/api/staff/appointments/${encodeURIComponent(appointmentId)}/reschedule`;
  const canReschedule = can("appointments.manage");
  const isLive = (s: Session) =>
    RESCHEDULABLE.has(s.completionStatus) &&
    new Date(s.startsAt).getTime() > now;
  // The server releases a consultation whole and a mentorship by the session;
  // a plan's sessions span weeks, and a week is all one release may take.
  const perSession = v.type === "MENTORSHIP";
  const whole = v.type === "CONSULTATION";
  const tooSoon = (s: Session) =>
    new Date(s.startsAt).getTime() <= now + RESCHEDULE_LEAD_TIME_MS;
  const mentorshipId = v.type === "MENTORSHIP" ? v.mentorshipId : null;
  // A booking with no session yet may still be awaiting its times.
  const canCancel =
    can("appointments.cancelForPlatform") &&
    v.cancellable &&
    (v.sessions.length === 0 || v.sessions.some(isLive));

  return (
    <section aria-label="Actions" className="space-y-4">
      <h3 className="text-sm font-semibold">Actions</h3>

      <div className="space-y-1 text-sm">
        <p className="font-medium">Sessions</p>
        {v.sessions.length === 0 && (
          <p className="text-muted-foreground">No sessions yet.</p>
        )}
        <ul className="divide-y divide-border rounded-md border">
          {v.sessions.map((s) => (
            <li
              key={s.id}
              className="flex flex-wrap items-center justify-between gap-2 p-2"
            >
              <span className="min-w-0 flex-1">
                #{s.ordinal} · <OperatorTime value={s.startsAt} /> –{" "}
                <OperatorTime
                  value={s.endsAt}
                  kind={operatorEndKind(s.startsAt, s.endsAt)}
                />{" "}
                ·{" "}
                {s.parked
                  ? "Waiting on a decision"
                  : slotStatusBadge(s.completionStatus).label}
                {s.outcome ? ` · ${SESSION_OUTCOME_LABEL[s.outcome]}` : ""}
              </span>
              {DECIDED.has(s.completionStatus) &&
                new Date(s.endsAt).getTime() < now && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setTarget(s)}
                  >
                    Set outcome
                  </Button>
                )}
              {canReschedule && perSession && isLive(s) && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={tooSoon(s)}
                  onClick={() =>
                    setDoor({
                      url: rescheduleUrl,
                      title: `Release session #${s.ordinal} for rescheduling`,
                      description: RESCHEDULE_COPY,
                      confirm: "Release",
                      body: { slotIds: [s.id] },
                      success: () => "Session released for rescheduling",
                    })
                  }
                >
                  Release for rescheduling
                </Button>
              )}
              {canReschedule &&
                (perSession || whole) &&
                isLive(s) &&
                tooSoon(s) && (
                  <span className="text-xs text-muted-foreground">
                    Starts in less than 24 hours.
                  </span>
                )}
            </li>
          ))}
        </ul>
        {canReschedule && !perSession && !whole && v.sessions.some(isLive) && (
          <p className="text-xs text-muted-foreground">{NO_RELEASE[v.type]}</p>
        )}
        <div className="flex flex-wrap gap-2">
          {canReschedule && whole && v.sessions.some(isLive) && (
            <Button
              size="sm"
              variant="outline"
              disabled={v.sessions.filter(isLive).some(tooSoon)}
              onClick={() =>
                setDoor({
                  url: rescheduleUrl,
                  title: "Release this booking for rescheduling",
                  description: `Releases every live session. ${RESCHEDULE_COPY}`,
                  confirm: "Release",
                  success: () => "Booking released for rescheduling",
                })
              }
            >
              Release booking for rescheduling
            </Button>
          )}
          {canCancel && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setCancelOpen(true)}
            >
              Cancel booking
            </Button>
          )}
        </div>
      </div>

      {v.removedSeats.length > 0 && (
        <div className="space-y-1 text-sm">
          <p className="font-medium">Removed attendees</p>
          <ul className="divide-y divide-border rounded-md border">
            {v.removedSeats.map((seat) => (
              <li
                key={seat.userId}
                className="flex flex-wrap items-center justify-between gap-2 p-2"
              >
                <span className="min-w-0 flex-1">
                  {seat.name || "Attendee"} · {REMOVAL_WORDS[seat.removal]}
                  {seat.paidSeat && " · paid seat: support rejoins them"}
                </span>
                {can("appointments.liftSeatRemoval") && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setDoor(seatLiftDoor(appointmentId, seat))}
                  >
                    Allow back
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="space-y-1 text-sm">
        <p className="font-medium">Payment</p>
        {v.payments.length === 0 && (
          <p className="text-muted-foreground">No payment on this booking.</p>
        )}
        <ul className="divide-y divide-border rounded-md border">
          {v.payments.map((p) => (
            <li
              key={p.id}
              className="flex flex-wrap items-center justify-between gap-2 p-2"
            >
              <span className="min-w-0 flex-1">
                {formatCurrencyAmount(p.amountPaise, p.currency)} ·{" "}
                {paymentStatusBadge(p.status).label}
                {p.refundedPaise > 0
                  ? ` · ${formatCurrencyAmount(p.refundedPaise, p.currency)} refunded`
                  : ""}
                {p.pendingRefundPaise > 0
                  ? ` · ${formatCurrencyAmount(p.pendingRefundPaise, p.currency)} refund pending`
                  : ""}
              </span>
              {can("refunds.manage") && p.refundable && (
                <Button size="sm" variant="outline" asChild>
                  <Link
                    href={`${basePath}/money/refunds?door=issue&paymentId=${encodeURIComponent(p.id)}`}
                  >
                    Refund this payment
                  </Link>
                </Button>
              )}
            </li>
          ))}
        </ul>
      </div>

      {can("classSeries.money") && mentorshipId && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => setDoor(expireUnbookedPlanDoor(mentorshipId))}
        >
          Expire and refund if no session was booked
        </Button>
      )}

      {can("appointments.manage") && (
        <BookingDocumentsOps appointmentId={appointmentId} />
      )}

      {target && (
        <SetOutcomeDialog
          key={target.id}
          occurrenceId={target.id}
          isGroupSession={v.type === "CLASS" || v.type === "WEBINAR"}
          initial={target.outcome ?? "INCONCLUSIVE"}
          invalidate={[["booking-ops"], ["sessions-needs-human"]]}
          onClose={() => setTarget(null)}
        />
      )}
      <DoorDialog
        key={door ? door.url : "none"}
        door={door}
        invalidate={[["booking-ops"], ["staff-appointment-timeline"]]}
        onClose={() => setDoor(null)}
      />
      <PlatformCancelDoor
        appointmentId={appointmentId}
        open={cancelOpen}
        invalidate={[["booking-ops"], ["staff-appointment-timeline"]]}
        onClose={() => setCancelOpen(false)}
      />
    </section>
  );
}
