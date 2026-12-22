"use client";

import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ledgerCheck } from "@/lib/backoffice/ledger-check";
import type { FleetSwitchView } from "@/lib/cron/fleet-switch-read";
import {
  quotaReserveSentence,
  RESERVE_OFF_WARNING,
  stopReasonWords,
  waitingEmails,
  type SendingStopView,
} from "@/lib/email/sending-stop-copy";
import { OperatorTime } from "@/lib/time/operator-time";
import { useReconcileOverview } from "./system-health-queries";

const STOP_FROM_LIMIT =
  "; the plan limit in force was reached, and a higher limit lifts it";
const STOP_FROM_REFUSAL = "; Resend refused a send";

/** What the page says when the scheduler is standing down; null while it runs or cannot be read. */
function pausedSentence(fleet: FleetSwitchView | null): string | null {
  if (!fleet || fleet.netlifyTickerRuns) return null;
  return fleet.value === "paused-prelaunch"
    ? "Scheduled jobs are paused before launch. Nothing runs on its own; use Run now."
    : `Scheduled jobs are held: the schedule is switched to "${fleet.value}".`;
}

/**
 * The facts that change how the rest of the page reads, each shown only while
 * it is true: scheduled jobs are not running, email sending is stopped or a
 * mail tier is held for the quota, and the last full ledger check was not
 * clean. A fact that cannot be read shows nothing.
 */
export function SystemHealthBanners({
  fleet,
  emailStop = null,
}: Readonly<{
  /** The schedule switch as the server read it for this page; null when unreadable. */
  fleet: FleetSwitchView | null;
  /** The account's sending stop, the quota and the tiers it holds, and the mail waiting; null while none applies. */
  emailStop?: SendingStopView | null;
}>) {
  const { basePath } = useBackofficeCapability();
  const paused = pausedSentence(fleet);
  const report = useReconcileOverview().data?.ledgerReport ?? null;
  const ledger = ledgerCheck(report);
  const ledgerNotClean = report !== null && ledger?.notClean === true;
  const stop = emailStop?.stop ?? null;
  const reserve = emailStop ? quotaReserveSentence(emailStop) : null;
  const reserveOff = emailStop?.reserveOff === true;

  if (!paused && !stop && !reserve && !reserveOff && !ledgerNotClean) {
    return null;
  }
  return (
    <div className="space-y-2">
      {paused && (
        <Alert>
          <AlertDescription>{paused}</AlertDescription>
        </Alert>
      )}
      {emailStop && stop && (
        <Alert>
          <AlertDescription>
            Email sending stopped until <OperatorTime value={stop.until} /> (
            {stopReasonWords(stop.reason)}
            {stop.fromLimit ? STOP_FROM_LIMIT : STOP_FROM_REFUSAL}),{" "}
            {waitingEmails(emailStop.waiting)}.
          </AlertDescription>
        </Alert>
      )}
      {emailStop && reserve && (
        <Alert>
          <AlertDescription>
            {reserve}, {waitingEmails(emailStop.waiting)}.
          </AlertDescription>
        </Alert>
      )}
      {reserveOff && (
        <Alert>
          <AlertDescription>
            {RESERVE_OFF_WARNING}. Set the plan&apos;s monthly limit below.
          </AlertDescription>
        </Alert>
      )}
      {ledgerNotClean && (
        <Alert variant="destructive">
          <AlertDescription>
            The last ledger check (<OperatorTime value={report.runAt} />){" "}
            {ledger.verdict}.{" "}
            <Link
              href={`${basePath}/system-jobs?tab=jobs&q=ledger`}
              className="underline underline-offset-2"
            >
              Open the ledger check
            </Link>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
