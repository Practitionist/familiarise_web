"use client";

import { useCallStateHooks } from "@stream-io/video-react-sdk";
import { Lock, LockOpen } from "lucide-react";
import type { ReactNode } from "react";

import { isOneToManyAppointmentType } from "@/lib/meetings/room-ready";

import { type SessionInfo, useSessionClock } from "../session-info";

/** Whether learners can speak for themselves in this class room. */
function LockSign({
  locked,
  isRead,
}: Readonly<{ locked: boolean; isRead: boolean }>) {
  const Padlock = locked ? Lock : LockOpen;
  return (
    <span
      data-testid="lock-sign"
      aria-live={isRead ? "polite" : "off"}
      className="inline-flex shrink-0 items-center gap-1 font-semibold text-white"
    >
      <Padlock aria-hidden className="h-3.5 w-3.5" />
      {locked ? "Room locked" : "Room open"}
    </span>
  );
}

/** The session's name and who is in it. */
function RoomTitle({
  info,
  locked,
  readsLock,
}: Readonly<{
  info: SessionInfo;
  locked: boolean | null;
  readsLock: boolean;
}>) {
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
      <div className="flex min-w-0 gap-x-3 text-sm text-zinc-300">
        <p className="truncate">{subtitle()}</p>
        {locked !== null && <LockSign locked={locked} isRead={readsLock} />}
      </div>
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
  locked = null,
  readsLock = false,
}: Readonly<{
  info: SessionInfo;
  recording?: ReactNode;
  /** A class room's lock; null in every other room. */
  locked?: boolean | null;
  /** True while the line under the header does not speak of the lock, so the sign is read out itself. */
  readsLock?: boolean;
}>) {
  return (
    <header className="flex min-h-16 flex-wrap items-center gap-x-6 gap-y-1 px-4 py-2 md:px-6 landscape-compact:min-h-0 landscape-compact:py-1">
      <RoomTitle info={info} locked={locked} readsLock={readsLock} />
      {recording}
      <RoomClock info={info} />
    </header>
  );
}
