/**
 * @jest-environment node
 */

/**
 * A plan under a payment dispute: the verdict moves its end out by the time
 * frozen or ends it now, and every door that places a session asks the guard.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/booking/reschedule-restore", () => ({
  settleParentAfterReschedule: jest.fn(),
}));
jest.mock("@/lib/booking/backup-interest", () => ({
  stageNoticesForFreedWindows: jest.fn(),
  flushBackupInterestNotices: jest.fn(),
}));
jest.mock("@/lib/novu/stage-bell", () => ({ stageBell: jest.fn() }));
jest.mock("@/lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: jest.fn(),
}));
jest.mock("@/lib/novu/humanize", () => ({}));
jest.mock("@/lib/novu/resolve-href", () => ({}));
jest.mock("@/lib/email/senders/booking", () => ({}));

import type { Tx } from "@/lib/prisma";
import { applyDisputeVerdictToPlan } from "@/lib/booking/dispute-freeze";
import { bookingIsFrozen } from "@/lib/payments/dispute-guard";

const DAY_MS = 86_400_000;
const NOW = new Date("2027-03-20T00:00:00.000Z");
const ENDS = new Date("2027-04-30T00:00:00.000Z");

function planTx(sub: Record<string, unknown> | null) {
  const updateMany = jest.fn(async (_args: unknown) => ({ count: 1 }));
  const tx = {
    payment: {
      findUnique: jest.fn(async () => ({ appointment: { subscription: sub } })),
    },
    subscription: { updateMany },
  } as unknown as Tx;
  return { tx, updateMany };
}
const livePlan = (planEndsAt: Date = ENDS) => ({
  id: "sub-1",
  status: "APPROVED",
  planEndsAt,
  schedulingPeriodStartsAt: new Date("2027-01-01T00:00:00.000Z"),
  schedulingTimezone: "UTC",
  subscriptionPlan: { durationInMonths: 3 },
});
const verdict = (tx: Tx, settledAs: "won" | "lost") =>
  applyDisputeVerdictToPlan(tx, {
    paymentId: "pay-1",
    openedAt: new Date(NOW.getTime() - 20 * DAY_MS),
    settledAs,
    now: NOW,
  });

describe("the plan's half of a dispute verdict", () => {
  it("won: the end moves out by the time the dispute was open, on the end it read", async () => {
    const { tx, updateMany } = planTx(livePlan());
    await verdict(tx, "won");
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "sub-1", status: "APPROVED", planEndsAt: ENDS },
      data: { planEndsAt: new Date(ENDS.getTime() + 20 * DAY_MS) },
    });
  });

  it("lost: the plan ends now, for the plan-end pass to settle", async () => {
    const { tx, updateMany } = planTx(livePlan());
    await verdict(tx, "lost");
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "sub-1", status: "APPROVED", planEndsAt: ENDS },
      data: { planEndsAt: NOW },
    });
  });

  it.each([
    ["a payment that bought no plan", null, "won"],
    [
      "a plan that is no longer live",
      { ...livePlan(), status: "CANCELLED" },
      "won",
    ],
    [
      "a lost plan already past its end",
      livePlan(new Date(NOW.getTime() - 1)),
      "lost",
    ],
  ] as const)("writes nothing for %s", async (_label, sub, settledAs) => {
    const { tx, updateMany } = planTx(sub);
    await verdict(tx, settledAs);
    expect(updateMany).not.toHaveBeenCalled();
  });
});

it("the guard reads live disputes on the payments it is given, on the client it is given", async () => {
  const findFirst = jest.fn(async (_args: unknown) => ({ id: "d-1" }));
  expect(
    await bookingIsFrozen({ dispute: { findFirst } } as never, {
      appointmentId: "apt-1",
    }),
  ).toBe(true);
  expect(findFirst).toHaveBeenCalledWith({
    where: {
      payment: { appointmentId: "apt-1" },
      status: {
        notIn: ["WON", "LOST", "CHARGE_REFUNDED", "CLOSED", "WARNING_CLOSED"],
      },
    },
    select: { id: true },
  });
});

it.each([
  [
    "lib/booking/allocation/guards.ts",
    /bookingIsFrozen\(tx, \{\s*appointment: \{ \[`\$\{eventType\}Id`\]: eventId \},\s*\}\)/,
  ],
  [
    "lib/booking/incident-rebook.ts",
    /bookingIsFrozen\(tx, \{\s*appointmentId: voided\.appointmentId,?\s*\}\)/,
  ],
  [
    "lib/booking/reschedule-restore.ts",
    /bookingIsFrozen\(tx, \{ appointmentId: request\.appointmentId \}\)/,
  ],
  [
    "scripts/appointments/settle-cancelled-sessions.ts",
    /bookingIsFrozen\(tx, \{ appointmentId \}\)/,
  ],
])("%s asks the guard inside its transaction", (file, call) => {
  expect(readFileSync(join(__dirname, "..", "..", file), "utf8")).toMatch(call);
});
