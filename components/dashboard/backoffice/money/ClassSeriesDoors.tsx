"use client";

import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { ClassSeriesView } from "@/lib/backoffice/class-series-types";
import { enumLabel, fundingRailLabel } from "@/lib/labels/money-labels";
import { formatCurrencyAmount } from "@/utils/formatting";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { DoorDialog, type Door } from "./DoorDialog";
import { RefundDoorDialog, type RefundDoor } from "./RefundDoorDialog";
import { refundMissedSessionDoor } from "./settlement-doors";
import { formatOperatorInstant } from "@/lib/time/operator-zone";

function seatLabel(s: ClassSeriesView["seats"][number]): string {
  const rail = s.rail ? fundingRailLabel(s.rail) : "Unpaid";
  const unit = formatCurrencyAmount(s.unitPaise, "INR");
  return `${s.name ?? s.userId} · ${enumLabel(s.status)} · ${rail} · ${s.delivered}/${s.held} delivered · ${unit} a session`;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Failed to load");
  return res.json() as Promise<T>;
}

/** One class's series read; `initial` is the server's own read of it. */
export function useClassSeries(classId: string, initial?: ClassSeriesView) {
  return useQuery({
    queryKey: ["class-series", classId],
    queryFn: () =>
      getJson<ClassSeriesView>(`/api/admin/class-series/${classId}`),
    initialData: initial,
    staleTime: 10_000,
  });
}

/**
 * The actions on one class series, on its own page. Staff cancel a session
 * for the host, grant a make-up, flag reliability and leave notes; admins also
 * refund a learner in place of a make-up, cancel the whole series, refund a
 * missed session once its make-up window is over, and refund one seat: every
 * action that moves money.
 */
export function ClassSeriesDoors({
  classId,
  initial,
}: Readonly<{ classId: string; initial?: ClassSeriesView }>) {
  // Every door that moves money is `classSeries.money` (admin tree only).
  const canMoveMoney = useBackofficeCapability().can("classSeries.money");
  const [door, setDoor] = useState<Door | null>(null);
  const [refund, setRefund] = useState<{
    door: RefundDoor;
    paymentId: string;
  } | null>(null);

  const view = useClassSeries(classId, initial);
  const base = `/api/admin/class-series/${classId}`;
  const v = view.data;

  return (
    <div className="space-y-4">
      {v && (
        <>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Series</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <p>
                {v.series.delivered} of {v.series.N} sessions delivered,{" "}
                {v.series.remaining} still ahead, {v.series.misses} missed (
                {v.series.hostMisses} by the host).{" "}
                {v.series.exitRight
                  ? "Learners may leave with every undelivered session refunded."
                  : `Learners have no exit right yet: it opens at 3 host misses within 30 days, or ${v.series.exitThreshold} misses in all.`}
              </p>
              <p>
                Reliability flag:{" "}
                {v.reliability.active
                  ? `on since ${formatOperatorInstant(v.reliability.since ?? "")}`
                  : "off"}
                .
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setDoor({
                      url: `${base}/reliability`,
                      title: v.reliability.active
                        ? "Clear the reliability flag"
                        : "Apply the reliability flag",
                      description:
                        "The latest flag event on this class decides whether it is on.",
                      confirm: v.reliability.active ? "Clear" : "Apply",
                      body: { state: v.reliability.active ? "clear" : "apply" },
                      success: () =>
                        v.reliability.active
                          ? "Reliability flag cleared"
                          : "Reliability flag applied",
                    })
                  }
                >
                  {v.reliability.active ? "Clear flag" : "Apply flag"}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setDoor({
                      url: `${base}/note`,
                      title: "Add a note",
                      description: "The note is kept in the audit log.",
                      confirm: "Save note",
                      success: () => "Note saved",
                    })
                  }
                >
                  Add note
                </Button>
                {canMoveMoney && (
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() =>
                      setDoor({
                        url: `${base}/cancel-series`,
                        title: "Cancel the whole series",
                        description:
                          "Every seat is refunded for the sessions not delivered.",
                        confirm: "Cancel series",
                        success: () => "Series cancelled",
                        typed: TYPED_CONFIRM_WORDS.cancel,
                        warning:
                          "Every remaining session is cancelled for every attendee, and each seat's refund is sent. A cancel cannot be undone.",
                      })
                    }
                  >
                    Cancel whole series
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>

          <Section title="Upcoming sessions">
            {v.upcoming.map((o) => (
              <Row
                key={o.id}
                label={`#${o.ordinal} · ${formatOperatorInstant(o.startsAt)}`}
              >
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setDoor({
                      url: `${base}/cancel-session`,
                      title: "Cancel this session for the host",
                      description:
                        "It counts as a host miss and must be made up within 14 days or refunded.",
                      confirm: "Cancel session",
                      body: { occurrenceId: o.id },
                      success: () => "Session cancelled for the host",
                      typed: TYPED_CONFIRM_WORDS.cancel,
                      warning:
                        "The session is cancelled for every attendee and they are told. A cancel cannot be undone.",
                    })
                  }
                >
                  Cancel for host
                </Button>
              </Row>
            ))}
          </Section>

          <Section title="Missed sessions (cancelled by the host or voided)">
            {v.cancelledSessions.map((o) => (
              <Row
                key={o.id}
                label={`#${o.ordinal} · ${o.voided ? "voided" : "cancelled"} · was ${formatOperatorInstant(o.startsAt)} · ${
                  o.makeUp
                    ? `made up ${formatOperatorInstant(o.makeUp.startsAt)}`
                    : "no make-up"
                }${o.seatsSettledAt ? " · settled" : ""}`}
              >
                {!o.makeUp && !o.seatsSettledAt && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      setDoor({
                        url: `${base}/make-up`,
                        title: "Grant a make-up",
                        description:
                          "Same session number, new time. A time past the 14-day window needs the box below ticked.",
                        confirm: "Schedule make-up",
                        body: { occurrenceId: o.id },
                        extra: "make-up",
                        success: () => "Make-up scheduled",
                      })
                    }
                  >
                    Grant make-up
                  </Button>
                )}
                {canMoveMoney && !o.seatsSettledAt && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setDoor(refundMissedSessionDoor(o.id))}
                  >
                    Refund missed session
                  </Button>
                )}
              </Row>
            ))}
          </Section>

          <Section title="Seats">
            {v.seats.map((s) => (
              <Row key={s.userId} label={seatLabel(s)}>
                {v.cancelledSessions
                  .filter((o) => canMoveMoney && o.makeUp && !o.seatsSettledAt)
                  .map((o) => (
                    <Button
                      key={o.id}
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setDoor({
                          url: `${base}/skip-make-up`,
                          title: `Refund session #${o.ordinal} to this learner in place of its make-up`,
                          description:
                            "This learner gets one session's price back for this session. The same session is never refunded twice.",
                          confirm: "Refund session",
                          body: { occurrenceId: o.id, userId: s.userId },
                          success: () => "Session refunded to the learner",
                        })
                      }
                    >
                      Refund #{o.ordinal}, no make-up
                    </Button>
                  ))}
                {canMoveMoney && s.paymentId && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      setRefund({
                        door: s.rail === "CREDITS" ? "credits" : "issue",
                        paymentId: s.paymentId ?? "",
                      })
                    }
                  >
                    {s.rail === "CREDITS" ? "Return credits" : "Refund"}
                  </Button>
                )}
              </Row>
            ))}
          </Section>
        </>
      )}

      {/* The two dialogs are siblings, so their closed keys differ. */}
      <DoorDialog
        key={
          door ? `${door.url}:${JSON.stringify(door.body ?? {})}` : "no-door"
        }
        door={door}
        invalidate={[["class-series"], ["booking-ops"]]}
        onClose={() => setDoor(null)}
      />
      <RefundDoorDialog
        key={refund ? `${refund.door}-${refund.paymentId}` : "no-refund"}
        door={refund?.door ?? null}
        presetPaymentId={refund?.paymentId}
        onClose={() => setRefund(null)}
      />
    </div>
  );
}

function Section({
  title,
  children,
}: Readonly<{ title: string; children: ReactNode[] }>) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent>
        {children.length > 0 ? (
          <ul className="divide-y divide-border">{children}</ul>
        ) : (
          <p className="text-sm text-muted-foreground">None.</p>
        )}
      </CardContent>
    </Card>
  );
}

function Row({
  label,
  children,
}: Readonly<{ label: string; children?: ReactNode }>) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
      <span className="min-w-0 flex-1">{label}</span>
      <span className="flex flex-wrap gap-2">{children}</span>
    </li>
  );
}
