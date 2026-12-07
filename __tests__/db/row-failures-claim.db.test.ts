/** Two overlapping reporters claim one row failure once, on real Postgres; disposable CI database only. */
import { randomUUID } from "node:crypto";

jest.mock("@sentry/core", () => ({
  ...jest.requireActual("@sentry/core"),
  captureMessage: jest.fn(() => "event"),
}));

import * as Sentry from "@sentry/core";
import prisma from "../../lib/prisma";
import { reportNewRowFailures } from "../../lib/observability/row-failures";
import { resetSentryBudgetState } from "../../sentry.shared.config";

beforeEach(() => {
  resetSentryBudgetState();
  (Sentry.captureMessage as jest.Mock).mockClear();
  jest.spyOn(console, "error").mockImplementation(() => {});
});

it("pages once and records one finding when two reporters meet the same failure", async () => {
  const job = `db-tier-${randomUUID()}`;
  const failure = {
    id: `pay-${randomUUID()}`,
    error: new Error("Razorpay GET failed: 503"),
  };
  const report = () =>
    reportNewRowFailures({ job, subsystem: "payments", failures: [failure] });

  const counts = await Promise.all([report(), report(), report()]);

  expect(counts.map((c) => c.newFailures).sort()).toEqual([0, 0, 1]);
  expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
  const rows = await prisma.systemEvent.count({
    where: { correlationId: { startsWith: `standing:${job}:row-failure:` } },
  });
  expect(rows).toBe(1);
});
