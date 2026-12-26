"use client";

import { useEffect, useState } from "react";

import { LEARNER_JOIN_WINDOW_MS } from "@/lib/appointments/occurrences";
import { useSession } from "@/lib/auth-client";
import { signOutEverywhere } from "@/lib/auth/sign-out";

import type { MeetingAccessResult } from "../hooks/useGetCallById";
import { useReopenRoom } from "../hooks/useReopenRoom";
import { formatScheduledAt, formatTimeOfDay } from "../session-info";
import { APPOINTMENTS_HREF, SUPPORT_HREF } from "./booking-links";
import { roomButton, RoomPage, Spinner } from "./ui";

interface MeetingLobbyGateCardProps {
  meetingId: string;
  access: MeetingAccessResult;
  onRetryJoin: () => void;
}

function formatOpenCountdown(msUntilOpen: number): string {
  const totalSec = Math.max(0, Math.ceil(msUntilOpen / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  }
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

const MAX_AUTO_RETRIES = 3;
const AUTO_RETRY_BACKOFF_MS = 5_000;
const WINDOW_MINUTES = LEARNER_JOIN_WINDOW_MS / 60_000;

const BACK = { href: APPOINTMENTS_HREF, label: "Back to your appointments" };

const getHelp = (
  <a href={SUPPORT_HREF} className={roomButton("ghost")}>
    Get help
  </a>
);

/**
 * The page shown when `/api/meetings/[id]/join` refuses entry:
 * - `TOO_EARLY`: when the room opens, moving on by itself once it does.
 * - `SESSION_ENDED`: the room is closed; a host may reopen it inside the window.
 * - Anything else: the server's own sentence, with a way to another account.
 */
export function MeetingLobbyGateCard({
  meetingId,
  access,
  onRetryJoin,
}: Readonly<MeetingLobbyGateCardProps>) {
  const { data: session } = useSession();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [autoRetries, setAutoRetries] = useState(0);
  const { reopenRoom, isReopening, reopenError } = useReopenRoom(meetingId);

  const startsAt = access.startsAt ? new Date(access.startsAt) : null;
  const openAtMs = startsAt
    ? startsAt.getTime() - LEARNER_JOIN_WINDOW_MS
    : null;

  // Each retry bumps `autoRetries`, which re-arms the timer until the budget is spent.
  useEffect(() => {
    if (access.code !== "TOO_EARLY" || openAtMs === null) return;
    if (autoRetries >= MAX_AUTO_RETRIES) return;

    const retryAtMs = openAtMs + autoRetries * AUTO_RETRY_BACKOFF_MS;
    const id = window.setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (current >= retryAtMs) {
        window.clearInterval(id);
        setAutoRetries((attempts) => attempts + 1);
        onRetryJoin();
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [access.code, openAtMs, autoRetries, onRetryJoin]);

  const zone = session?.user?.timezone ?? null;

  if (access.code === "TOO_EARLY") {
    const msUntilOpen = openAtMs !== null ? openAtMs - nowMs : null;
    const opensAt = formatTimeOfDay(
      openAtMs === null ? null : new Date(openAtMs),
      zone,
    );
    const scheduled = formatScheduledAt(startsAt, zone);
    return (
      <RoomPage
        title={
          opensAt ? `The room opens at ${opensAt}.` : "The room isn’t open yet."
        }
        back={BACK}
        actions={
          <button
            type="button"
            onClick={onRetryJoin}
            className={roomButton("main")}
          >
            Check again
          </button>
        }
      >
        {scheduled ? (
          <p>
            Your session is scheduled for {scheduled}. The room opens{" "}
            {WINDOW_MINUTES} minutes before.
          </p>
        ) : (
          <p>{access.message}</p>
        )}
        {msUntilOpen !== null && msUntilOpen <= 0 && (
          <p data-testid="early-lobby-rechecking" role="status">
            {autoRetries >= MAX_AUTO_RETRIES
              ? "Still not open. Use Check again."
              : `Checking again (${autoRetries + 1} of ${MAX_AUTO_RETRIES})…`}
          </p>
        )}
        {msUntilOpen !== null && msUntilOpen > 0 && (
          <p data-testid="early-lobby-countdown" className="tabular-nums">
            You can keep this page open. It moves on by itself in{" "}
            {formatOpenCountdown(msUntilOpen)}.
          </p>
        )}
      </RoomPage>
    );
  }

  if (access.code === "SESSION_ENDED") {
    return (
      <RoomPage
        title="This session has ended."
        back={BACK}
        actions={
          <>
            {access.canReopen && (
              <button
                type="button"
                disabled={isReopening}
                data-testid="reopen-ended-session-button"
                onClick={() => void reopenRoom()}
                className={roomButton("main")}
              >
                {isReopening && <Spinner />}
                {isReopening ? "Reopening the room…" : "Reopen the room"}
              </button>
            )}
            {getHelp}
          </>
        }
      >
        <p>
          {access.canReopen
            ? "You can reopen it for a short while after the end, if someone still needs you."
            : "If it ended too soon or you couldn’t get in, tell us and we’ll look into it."}
        </p>
        {reopenError && (
          <p role="alert" className="font-semibold text-red-300">
            {reopenError}
          </p>
        )}
      </RoomPage>
    );
  }

  return (
    <RoomPage
      title="We can’t let you in."
      back={BACK}
      actions={
        <>
          <button
            type="button"
            onClick={() =>
              void signOutEverywhere(
                `/auth/signin?callbackUrl=${encodeURIComponent(`/meetings/${meetingId}`)}`,
              )
            }
            className={roomButton("main")}
          >
            Use another account
          </button>
          {getHelp}
        </>
      }
    >
      <p>{access.message}</p>
      {session?.user?.email && (
        <p>
          You’re signed in as {session.user.email}. If you booked with another
          email address, sign in with that one.
        </p>
      )}
    </RoomPage>
  );
}
