/**
 * @vitest-environment node
 */

/**
 * How the console words the latest full ledger check: only a finished check
 * that found something, or one that did not finish, is "not clean"; a check
 * still running is continued and never called a mismatch.
 */
import { expect, it } from "vitest";
import { ledgerCheck } from "../../lib/backoffice/ledger-check";
import type { ReconcileOverview } from "../../schemas/backoffice/reconciliation";

type Report = NonNullable<ReconcileOverview["ledgerReport"]>;

const report = (status: Report["status"], ok = false): Report => ({
  id: "report-1",
  runAt: "2026-10-23T00:00:00Z",
  isBalanced: ok,
  scope: "full",
  status,
});

it("offers continuation for an unfinished check without calling it a mismatch", () => {
  expect(ledgerCheck(report("RUNNING"))).toEqual({
    verdict: "The check is still going",
    badge: { label: "Running", tone: "info" },
    notClean: false,
    action: "Go on with it",
  });
});

it("distinguishes a check that did not finish from a finished one that found mismatches", () => {
  expect(ledgerCheck(report("FAILED"))).toEqual({
    verdict: "The check didn’t finish",
    badge: { label: "Not finished", tone: "critical" },
    notClean: true,
    action: "Start again",
  });
  expect(ledgerCheck(report("COMPLETED"))).toEqual({
    verdict: "The books don’t add up",
    badge: { label: "Look at it", tone: "critical" },
    notClean: true,
    action: "Check now",
  });
});

it("calls only a finished check with nothing found clean", () => {
  expect(ledgerCheck(report("COMPLETED", true))).toEqual({
    verdict: "The books add up",
    badge: { label: "Fine", tone: "success" },
    notClean: false,
    action: "Check now",
  });
});

it("does not invent a verdict for a check with no recorded completion", () => {
  // `ok` is false on such a row; that alone is not a mismatch.
  expect(ledgerCheck(report("UNKNOWN"))).toEqual({
    verdict: "We don’t know if the check finished",
    badge: { label: "Not known", tone: "neutral" },
    notClean: false,
    action: "Check now",
  });
});

it("has nothing to say before the first check", () => {
  expect(ledgerCheck(null)).toBeNull();
});
