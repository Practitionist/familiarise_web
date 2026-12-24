/**
 * @vitest-environment node
 */

/** The `reconcile-disputes` run row counts every error and always names the discovery failure. */

import { expect, it, vi } from "vitest";
const mockCleanupRoute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/cron/cleanup-route", async () => ({
  ...(await vi.importActual<typeof import("@/lib/cron/cleanup-route")>(
    "@/lib/cron/cleanup-route",
  )),
  cleanupRoute: (opts: unknown) => mockCleanupRoute(opts),
}));

import { CLEANUP_JOB_BUILDERS } from "@/lib/cron/cleanup-registry";
import type { RunItemCounts } from "@/lib/cron/run-outcome";

interface DisputeRun {
  totalProcessed: number;
  errors: string[];
}

it("keeps the list failure when more polls failed than the summary holds", () => {
  CLEANUP_JOB_BUILDERS["reconcile-disputes"].build();
  const opts: {
    summarize: (r: DisputeRun) => { errors: string[] };
    items: (r: DisputeRun) => RunItemCounts;
  } = mockCleanupRoute.mock.calls[0][0];
  const polls = [1, 2, 3, 4, 5, 6].map((n) => `Dispute disp_${n}: down`);
  const result = {
    totalProcessed: 6,
    errors: [...polls, "Dispute list: Too many requests"],
  };

  const { errors } = opts.summarize(result);
  expect(errors).toHaveLength(5);
  expect(errors).toContain("Dispute list: Too many requests");
  expect(opts.items(result)).toEqual({ processed: 6, errors: 7 });
});
