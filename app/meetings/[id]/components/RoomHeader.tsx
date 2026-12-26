"use client";

import { useCallStateHooks } from "@stream-io/video-react-sdk";
import type { ReactNode } from "react";

import { isOneToManyAppointmentType } from "@/lib/meetings/room-ready";

import { type SessionInfo, useSessionClock } from "../session-info";

/** The session's name and who is in it. */
function RoomTitle({ info }: Readonly<{ info: SessionInfo }>) {
  const { useParticipantCount } = useCallStateHooks();
  const count = useParticipantCount();
  const isGroup = isOneToManyAppointmentType(info.appointmentType);

  const subtitle = () => {
    if (!isGroup) {
      if (!info.counterpartName) return info.typeLabel;
      return info.typeLabel
        ? `${info.typeLabel} with ${info.counterpartName}`
        : `With ${info.counterpartName}`;
    }
    const people =
      info.appointmentType === "CLASS"
        ? `${count} here`
        : `${Math.max(0, count - 1)} watching`;
    return [info.typeLabel, people].filter(Boolean).join(", ");
  };

  return (
    <div className="min-w-0 flex-1">
      <h1 className="line-clamp-2 font-bold leading-tight">
        {info.offeringTitle ?? info.fallbackTitle}
      </h1>
      <p className="truncate text-sm text-zinc-300">{subtitle()}</p>
    </div>
  );
}

/** The one thing that ticks in the header, kept in its own leaf. */
function RoomClock({ info }: Readonly<{ info: SessionInfo }>) {
  const clock = useSessionClock(info.startsAt, info.endsAt);
  if (!clock.status) return null;
  return (
    <span className="whitespace-nowrap font-bold tabular-nums">
      {clock.status}
    </span>
  );
}

export function RoomHeader({
  info,
  recording,
}: Readonly<{ info: SessionInfo; recording?: ReactNode }>) {
  return (
    <header className="flex min-h-16 flex-wrap items-center gap-x-6 gap-y-1 px-4 py-2 md:px-6 landscape-compact:min-h-0 landscape-compact:py-1">
      <RoomTitle info={info} />
      {recording}
      <RoomClock info={info} />
    </header>
  );
}
