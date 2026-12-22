"use client";

import Link from "next/link";

import { humanizeEnum } from "@/lib/ui/tone";
import type { HostedSession } from "@/lib/enterprise/removal-obligations";

const startLabel = (startsAt: string | null) =>
  startsAt
    ? new Date(startsAt).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "No time booked yet";

/**
 * The bookings an expert still hosts here, each linked to the page that
 * cancels it. A trial has no organisation page: its two sides, or support, cancel it.
 */
export function HostedSessionsList({
  orgId,
  sessions,
}: Readonly<{ orgId: string; sessions: readonly HostedSession[] }>) {
  if (sessions.length === 0) return null;
  return (
    <div
      role="alert"
      className="space-y-3 rounded-md border bg-muted/40 p-3 text-sm"
    >
      <p className="font-medium text-foreground">
        This expert still hosts {sessions.length}{" "}
        {sessions.length === 1 ? "booking" : "bookings"} on your offerings
      </p>
      <p className="text-muted-foreground">
        Cancel each one, which refunds its learners, or let the sessions finish.
        Then remove or suspend the expert.
      </p>
      <ul className="max-h-60 space-y-2 overflow-y-auto">
        {sessions.map((s) => (
          <li key={s.appointmentId}>
            {s.kind === "TRIAL" ? (
              <span className="font-medium text-foreground">{s.title}</span>
            ) : (
              <Link
                href={`/dashboard/organization/${orgId}/appointments/${s.appointmentId}`}
                className="font-medium text-foreground underline underline-offset-2"
              >
                {s.title}
              </Link>
            )}
            <span className="block text-muted-foreground">
              {humanizeEnum(s.kind)} · {startLabel(s.startsAt)}
              {s.kind === "TRIAL" &&
                " · Ask the expert, the learner or our support team to cancel it"}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
