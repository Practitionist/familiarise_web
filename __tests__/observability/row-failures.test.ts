/**
 * @jest-environment node
 */

/**
 * The once-per-failure report a refund sweep sends: a fresh event, not the
 * failure's own error object, so an error some door already captured still
 * reaches Sentry; and a change of gateway status is a new failure kind.
 */

jest.mock("@sentry/core", () => ({
  ...jest.requireActual("@sentry/core"),
  captureException: jest.fn(() => "event-1"),
  captureMessage: jest.fn(() => "event-2"),
}));
const findings: Array<{ correlationId: string }> = [];
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    systemEvent: {
      findMany: jest.fn(async () => findings),
    },
  },
}));
jest.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEvent: jest.fn(
    async (event: { correlationId: string; context: unknown }) => {
      findings.push(event);
    },
  ),
}));

import * as Sentry from "@sentry/core";
import { reportSentryError } from "../../lib/observability/report";
import { reportNewRowFailures } from "../../lib/observability/row-failures";

const sent = () =>
  (Sentry.captureException as jest.Mock).mock.calls.length +
  (Sentry.captureMessage as jest.Mock).mock.calls.length;

beforeEach(() => {
  jest.clearAllMocks();
  findings.length = 0;
  jest.spyOn(console, "error").mockImplementation(() => {});
});

it("reports a failure whose error object a door already captured", async () => {
  const error = new Error("Refund failed at the gateway");
  reportSentryError(error, { subsystem: "payments", op: "refund" });
  const before = sent();

  await reportNewRowFailures({
    job: "reconcile-payment-status",
    subsystem: "payments",
    failures: [{ id: "pay-1", error }],
  });

  expect(sent()).toBe(before + 1);
});

it("treats a change of gateway status on the same row as a new failure", async () => {
  const run = (status: number) =>
    reportNewRowFailures({
      job: "retry-auto-refunds",
      subsystem: "payments",
      failures: [
        { id: "pay-1", error: new Error(`Razorpay GET failed: ${status}`) },
      ],
    });

  expect(await run(503)).toEqual({ newFailures: 1, repeatFailures: 0 });
  expect(await run(503)).toEqual({ newFailures: 0, repeatFailures: 1 });
  expect(await run(401)).toEqual({ newFailures: 1, repeatFailures: 0 });
});
