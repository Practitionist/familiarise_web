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
    verdict: "in progress",
    notClean: false,
    action: "Continue check",
  });
});

it("distinguishes a check that did not finish from a finished one that found mismatches", () => {
  expect(ledgerCheck(report("FAILED"))).toEqual({
    verdict: "did not finish",
    notClean: true,
    action: "Restart check",
  });
  expect(ledgerCheck(report("COMPLETED"))).toEqual({
    verdict: "found mismatches",
    notClean: true,
    action: "Run check now",
  });
});

it("calls only a finished check with nothing found clean", () => {
  expect(ledgerCheck(report("COMPLETED", true))).toEqual({
    verdict: "clean",
    notClean: false,
    action: "Run check now",
  });
});

it("does not invent a verdict for a check with no recorded completion", () => {
  // `ok` is false on such a row; that alone is not a mismatch.
  expect(ledgerCheck(report("UNKNOWN"))).toEqual({
    verdict: "completion not recorded",
    notClean: false,
    action: "Run check now",
  });
});

it("has nothing to say before the first check", () => {
  expect(ledgerCheck(null)).toBeNull();
});
