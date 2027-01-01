/**
 * Auto-scheduling reads one clock for its whole run: a time that had enough
 * notice when the search picked it is still good when the run checks and saves
 * it, also when the clock passes a quarter hour in between. A time a person
 * picks is judged by the clock at the check.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost, seedLearner } from "./harness";
import { halfHourStarts, publishOnly, seedRequest } from "./harness-host";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(async () => ({
    id: `order_${randomUUID()}`,
    client_secret: null,
  })),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/novu", () => {
  const noop = vi.fn(async () => []);
  return new Proxy(
    {},
    {
      has: (_target, prop) => prop !== "then",
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});

import { allocate } from "../../../lib/booking/allocation";
import { ScheduleValidationService } from "../../../utils/scheduling-engine/ScheduleValidationService";

const QUARTER_TO_EIGHT = futureAt(1, 7, 45);

/** Only the application's clock is set; timers and the database's clock stay real. */
const clockAt = (at: Date) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
};

/** The clock reaches `at` after the search, before the picked times are checked. */
const clockReachesBeforeTheCheck = (at: Date) => {
  const validate = ScheduleValidationService.prototype.validate;
  vi.spyOn(ScheduleValidationService.prototype, "validate").mockImplementation(
    function (this: ScheduleValidationService, ...args) {
      vi.setSystemTime(at);
      return validate.apply(this, args);
    },
  );
};

/** A request for one hour with an expert who is free all week; a free plan is settled, a priced one is not. */
async function request({ settled }: { settled: boolean }) {
  const host = await seedHost();
  await publishOnly(host, {
    startsAt: futureAt(0, 0),
    endsAt: futureAt(8, 0),
  });
  const { planId, consultationId } = await seedRequest(
    host,
    await seedLearner(),
  );
  if (settled) {
    await prisma.consultationPlan.update({
      where: { id: planId },
      data: { pricePaise: 0 },
    });
  }
  return consultationId;
}

const startsOf = async (consultationId: string) =>
  (
    await prisma.appointmentOccurrence.findMany({
      where: { appointment: { consultationId }, deletedAt: null },
      select: { startsAt: true },
    })
  ).map((row) => row.startsAt);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the auto-scheduler at a quarter hour", () => {
  it.each([
    ["a settled booking, 15 minutes ahead", true, futureAt(1, 8)],
    ["an unpaid request, 2 hours ahead", false, futureAt(1, 10)],
  ])(
    "keeps the time it picked when the clock passes the limit before the save: %s",
    async (_label, settled, expected) => {
      const eventId = await request({ settled });
      const limit = settled ? QUARTER_TO_EIGHT : futureAt(1, 8);
      clockAt(new Date(limit.getTime() - 60));
      clockReachesBeforeTheCheck(limit);

      expect(
        await allocate({ eventType: "consultation", eventId, mode: "auto" }),
      ).toMatchObject({ success: true });
      expect(await startsOf(eventId)).toEqual([expected]);
    },
  );

  it("takes the next time when the run starts exactly at the limit", async () => {
    const eventId = await request({ settled: true });
    clockAt(QUARTER_TO_EIGHT);

    expect(
      await allocate({ eventType: "consultation", eventId, mode: "auto" }),
    ).toMatchObject({ success: true });
    expect(await startsOf(eventId)).toEqual([futureAt(1, 8, 30)]);
  });

  it("still refuses a time the expert picked when it is too soon at the check", async () => {
    const eventId = await request({ settled: true });
    clockAt(new Date(QUARTER_TO_EIGHT.getTime() - 60));
    clockReachesBeforeTheCheck(QUARTER_TO_EIGHT);

    expect(
      await allocate({
        eventType: "consultation",
        eventId,
        mode: "manual",
        slots: halfHourStarts(futureAt(1, 8), 1),
      }),
    ).toMatchObject({ success: false });
    expect(await startsOf(eventId)).toEqual([]);
  });
});
