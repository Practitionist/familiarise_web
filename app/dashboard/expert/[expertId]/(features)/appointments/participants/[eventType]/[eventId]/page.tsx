"use client";

import { notFound, useParams } from "next/navigation";

import { EventRoster } from "@/components/events/EventRoster";
import { rosterKindOf } from "@/lib/events/roster-kind";

/** The roster of a webinar or class the expert gives. */
export default function EventParticipantsPage() {
  const { expertId, eventType, eventId } = useParams<{
    expertId: string;
    eventType: string;
    eventId: string;
  }>();
  const kind = rosterKindOf(eventType);
  // Anything else in the address is a hand-edit or a stale link.
  if (!kind) notFound();
  return (
    <EventRoster
      kind={kind}
      eventId={eventId}
      back={{
        href: `/dashboard/expert/${expertId}/appointments`,
        label: "Back to Appointments",
      }}
    />
  );
}
