"use client";

import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ledgerCheck } from "@/lib/backoffice/ledger-check";
import type { FleetSwitchView } from "@/lib/cron/fleet-switch-read";
import {
  stopReasonWords,
  waitingEmails,
  type SendingStopNotice,
} from "@/lib/email/sending-stop-copy";
import { OperatorTime } from "@/lib/time/operator-time";
import { useReconcileOverview } from "./system-health-queries";

/** What the page says when the scheduler is standing down; null while it runs or cannot be read. */
function pausedSentence(fleet: FleetSwitchView | null): string | null {
  if (!fleet || fleet.netlifyTickerRuns) return null;
  return fleet.value === "paused-prelaunch"
    ? "Scheduled jobs are paused before launch. Nothing runs on its own; use Run now."
    : `Scheduled jobs are held: the schedule is switched to "${fleet.value}".`;
}

/**
 * The facts that change how the rest of the page reads, each shown only while
 * it is true: scheduled jobs are not running, email sending is stopped, and
 * the last full ledger check was not clean. A fact that cannot be read shows nothing.
 */
export function SystemHealthBanners({
  fleet,
  emailStop = null,
}: Readonly<{
  /** The schedule switch as the server read it for this page; null when unreadable. */
  fleet: FleetSwitchView | null;
  /** The account's sending stop and the mail waiting behind it; null while sending runs. */
  emailStop?: (SendingStopNotice & { waiting: number }) | null;
}>) {
  const { basePath } = useBackofficeCapability();
  const paused = pausedSentence(fleet);
  const report = useReconcileOverview().data?.ledgerReport ?? null;
  const ledger = ledgerCheck(report);
  const ledgerNotClean = report !== null && ledger?.notClean === true;

  if (!paused && !emailStop && !ledgerNotClean) return null;
  return (
    <div className="space-y-2">
      {paused && (
        <Alert>
          <AlertDescription>{paused}</AlertDescription>
        </Alert>
      )}
      {emailStop && (
        <Alert>
          <AlertDescription>
            Email sending stopped until <OperatorTime value={emailStop.until} />{" "}
            ({stopReasonWords(emailStop.reason)}),{" "}
            {waitingEmails(emailStop.waiting)}.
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
