"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { Panel, PanelRows } from "@/components/dashboard/Panel";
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
import { ListRow } from "@/components/dashboard/backoffice/record-parts";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { BookingDocumentsOps } from "./BookingDocumentsOps";
import { DoorDialog, type Door } from "./DoorDialog";
import { EndTrialPlaceholder, isOpenPaidTrial } from "./EndTrialPlaceholder";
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

  const sessionWords = (s: Session) =>
    [
      s.parked
        ? "Waiting on a decision"
        : slotStatusBadge(s.completionStatus).label,
      s.outcome ? SESSION_OUTCOME_LABEL[s.outcome] : null,
    ]
      .filter(Boolean)
      .join(" · ");

  return (
    <section aria-label="Actions" className="space-y-6">
      <Panel title="Sessions" count={v.sessions.length || undefined}>
        {v.sessions.length === 0 && (
          <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
            No sessions yet.
          </p>
        )}
        <PanelRows>
          {v.sessions.map((s) => {
            const decided =
              DECIDED.has(s.completionStatus) &&
              new Date(s.endsAt).getTime() < now;
            const releasable = canReschedule && perSession && isLive(s);
            return (
              <ListRow
                key={s.id}
                title={
                  <>
                    #{s.ordinal} · <OperatorTime value={s.startsAt} /> –{" "}
                    <OperatorTime
                      value={s.endsAt}
                      kind={operatorEndKind(s.startsAt, s.endsAt)}
                    />
                  </>
                }
                detail={
                  <>
                    {sessionWords(s)}
                    {canReschedule &&
                      (perSession || whole) &&
                      isLive(s) &&
                      tooSoon(s) && (
                        <span className="block">
                          Starts in less than 24 hours.
                        </span>
                      )}
                  </>
                }
                actions={
                  decided || releasable ? (
                    <>
                      {decided && (
                        <Button
                          variant="outline"
                          className="min-h-10"
                          onClick={() => setTarget(s)}
                        >
                          Set outcome
                        </Button>
                      )}
                      {releasable && (
                        <Button
                          variant="outline"
                          className="min-h-10"
                          disabled={tooSoon(s)}
                          onClick={() =>
                            setDoor({
                              url: rescheduleUrl,
                              title: `Release session #${s.ordinal} for rescheduling`,
                              description: RESCHEDULE_COPY,
                              confirm: "Release",
                              body: { slotIds: [s.id] },
                              success: () =>
                                "Session released for rescheduling",
                            })
                          }
                        >
                          Release for rescheduling
                        </Button>
                      )}
                    </>
                  ) : undefined
                }
              />
            );
          })}
        </PanelRows>
        {canReschedule && !perSession && !whole && v.sessions.some(isLive) && (
          <p className="border-t border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
            {NO_RELEASE[v.type]}
          </p>
        )}
        {can("appointments.cancelForPlatform") && isOpenPaidTrial(v) && (
          <EndTrialPlaceholder />
        )}
        {((canReschedule && whole && v.sessions.some(isLive)) || canCancel) && (
          <div className="flex flex-wrap justify-end gap-2 border-t border-border px-4 py-3 sm:px-5">
            {canReschedule && whole && v.sessions.some(isLive) && (
              <Button
                variant="outline"
                className="min-h-10"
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
                variant="outline"
                className="min-h-10"
                onClick={() => setCancelOpen(true)}
              >
                Cancel booking
              </Button>
            )}
          </div>
        )}
      </Panel>

      {v.removedSeats.length > 0 && (
        <Panel title="Removed attendees">
          <PanelRows>
            {v.removedSeats.map((seat) => (
              <ListRow
                key={seat.userId}
                title={seat.name || "Attendee"}
                detail={`${REMOVAL_WORDS[seat.removal]}${seat.paidSeat ? " · paid seat: support rejoins them" : ""}`}
                actions={
                  can("appointments.liftSeatRemoval") ? (
                    <Button
                      variant="outline"
                      className="min-h-10"
                      onClick={() => setDoor(seatLiftDoor(appointmentId, seat))}
                    >
                      Allow back
                    </Button>
                  ) : undefined
                }
              />
            ))}
          </PanelRows>
        </Panel>
      )}

      <Panel title="Payment">
        {v.payments.length === 0 && (
          <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
            No payment on this booking.
          </p>
        )}
        <PanelRows>
          {v.payments.map((p) => (
            <ListRow
              key={p.id}
              title={formatCurrencyAmount(p.amountPaise, p.currency)}
              detail={[
                paymentStatusBadge(p.status).label,
                p.refundedPaise > 0
                  ? `${formatCurrencyAmount(p.refundedPaise, p.currency)} refunded`
                  : null,
                p.pendingRefundPaise > 0
                  ? `${formatCurrencyAmount(p.pendingRefundPaise, p.currency)} refund pending`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              actions={
                can("refunds.manage") && p.refundable ? (
                  <Button variant="outline" className="min-h-10" asChild>
                    <Link
                      href={`${basePath}/money/refunds?door=issue&paymentId=${encodeURIComponent(p.id)}`}
                    >
                      Refund this payment
                    </Link>
                  </Button>
                ) : undefined
              }
            />
          ))}
        </PanelRows>
        {can("classSeries.money") && mentorshipId && (
          <div className="flex justify-end border-t border-border px-4 py-3 sm:px-5">
            <Button
              variant="outline"
              className="h-auto min-h-10 whitespace-normal"
              onClick={() => setDoor(expireUnbookedPlanDoor(mentorshipId))}
            >
              Expire and refund if no session was booked
            </Button>
          </div>
        )}
      </Panel>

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
