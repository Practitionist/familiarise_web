"use client";

import type { ReactNode } from "react";

import type { FleetSwitchView } from "@/lib/cron/fleet-switch-read";
import {
  quotaReserveSentence,
  RESERVE_OFF_WARNING,
  stopReasonWords,
  waitingEmails,
  type SendingStopView,
} from "@/lib/email/sending-stop-copy";
import { OperatorTime } from "@/lib/time/operator-time";

/** What the page says when the scheduler is standing down; null while it runs or cannot be read. */
function pausedSentence(fleet: FleetSwitchView | null): string | null {
  if (!fleet || fleet.netlifyTickerRuns) return null;
  return fleet.value === "paused-prelaunch"
    ? "Jobs are paused, so nothing runs by itself. You can still run one by hand."
    : `Jobs are held back: the switch says “${fleet.value}”. You can still run one by hand.`;
}

/**
 * The facts that change how the rest of the page reads, each shown only while
 * it is true: jobs are not running, or email is stopped or held back. A fact
 * that cannot be read shows nothing.
 */
export function SystemHealthBanners({
  fleet,
  emailStop = null,
}: Readonly<{
  /** The schedule switch as the server read it for this page; null when unreadable. */
  fleet: FleetSwitchView | null;
  /** The account's sending stop, the quota and the tiers it holds, and the mail waiting; null when unreadable. */
  emailStop?: SendingStopView | null;
}>) {
  const paused = pausedSentence(fleet);
  const stop = emailStop?.stop ?? null;
  const reserve = emailStop ? quotaReserveSentence(emailStop) : null;
  const reserveOff = emailStop?.reserveOff === true;
  if (!paused && !stop && !reserve && !reserveOff) return null;
  return (
    <div className="space-y-2">
      {paused && <Notice>{paused}</Notice>}
      {emailStop && stop && (
        <Notice>
          No email goes out until <OperatorTime value={stop.until} />:{" "}
          {stopReasonWords(stop.reason)}, {waitingEmails(emailStop.waiting)}.{" "}
          {stop.fromLimit
            ? "Raise the limit in Problems if our plan allows more."
            : "Resend refused the last one."}
        </Notice>
      )}
      {emailStop && reserve && (
        <Notice>
          {reserve}. {upperFirst(waitingEmails(emailStop.waiting))}.
        </Notice>
      )}
      {reserveOff && (
        <Notice>{RESERVE_OFF_WARNING}. Set the limit in Problems.</Notice>
      )}
    </div>
  );
}

const upperFirst = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

function Notice({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <p className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 sm:px-5">
      {children}
    </p>
  );
}
