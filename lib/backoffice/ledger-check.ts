import type { Tone } from "@/lib/ui/tone";
import type { ReconcileOverview } from "@/schemas/backoffice/reconciliation";

type LedgerReport = NonNullable<ReconcileOverview["ledgerReport"]>;

export interface LedgerCheck {
  /** What the latest full check found, in a few words. */
  verdict: string;
  badge: { label: string; tone: Tone };
  /** The check finished and found a mismatch, or did not finish. */
  notClean: boolean;
  /** What the check's action does next. */
  action: "Check now" | "Go on with it" | "Start again";
}

/**
 * The latest full ledger check as the console words it. A check still running
 * or one with no recorded completion is not called a mismatch.
 */
export function ledgerCheck(report: LedgerReport | null): LedgerCheck | null {
  if (!report) return null;
  switch (report.status) {
    case "RUNNING":
      return {
        verdict: "The check is still going",
        badge: { label: "Running", tone: "info" },
        notClean: false,
        action: "Go on with it",
      };
    case "FAILED":
      return {
        verdict: "The check didn’t finish",
        badge: { label: "Not finished", tone: "critical" },
        notClean: true,
        action: "Start again",
      };
    case "UNKNOWN":
      return {
        verdict: "We don’t know if the check finished",
        badge: { label: "Not known", tone: "neutral" },
        notClean: false,
        action: "Check now",
      };
    case "COMPLETED":
      return {
        verdict: report.isBalanced
          ? "The books add up"
          : "The books don’t add up",
        badge: report.isBalanced
          ? { label: "Fine", tone: "success" }
          : { label: "Look at it", tone: "critical" },
        notClean: !report.isBalanced,
        action: "Check now",
      };
  }
}
