import type { ReconcileOverview } from "@/schemas/backoffice/reconciliation";

type LedgerReport = NonNullable<ReconcileOverview["ledgerReport"]>;

export interface LedgerCheck {
  /** What the latest full ledger check found, in a few words. */
  verdict: string;
  /** The check finished and found a mismatch, or did not finish: the page says so at the top. */
  notClean: boolean;
  /** What the check's action does next. */
  action: "Run check now" | "Continue check" | "Restart check";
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
        verdict: "in progress",
        notClean: false,
        action: "Continue check",
      };
    case "FAILED":
      return {
        verdict: "did not finish",
        notClean: true,
        action: "Restart check",
      };
    case "UNKNOWN":
      return {
        verdict: "completion not recorded",
        notClean: false,
        action: "Run check now",
      };
    case "COMPLETED":
      return {
        verdict: report.isBalanced ? "clean" : "found mismatches",
        notClean: !report.isBalanced,
        action: "Run check now",
      };
  }
}
