/**
 * @vitest-environment node
 */

/** One bell a day per host and co-host, naming who joined; never per seat, never on an empty day. */

import { describe, expect, it, vi } from "vitest";
import type { PrismaLike } from "@/lib/prisma";
import {
  closedSummaryDay,
  seatsSoldText,
  sendSeatsSoldSummaries,
} from "@/lib/booking/seats-sold-summary";

const IST = "Asia/Kolkata";
// 20:10 in India on 10 March.
const EVENING = new Date("2026-03-10T14:40:00Z");
const TODAY_NOON = new Date("2026-03-10T06:30:00Z");
const YESTERDAY_NOON = new Date("2026-03-09T06:30:00Z");

const person = (id: string, timezone = IST) => ({
  deletedAt: null,
  user: { id, timezone },
});
const event = (
  id: string,
  title: string,
  kind: "webinar" | "class" = "webinar",
  cohosts = [person("cohost")],
  organizationId: string | null = null,
) => {
  const plan = {
    title,
    expertProfile: person("host"),
    collaborators: cohosts.map((expertProfile) => ({ expertProfile })),
  };
  return {
    id,
    organizationId,
    organization: null,
    webinar: kind === "webinar" ? { webinarPlan: plan } : null,
    class: kind === "class" ? { classPlan: plan } : null,
  };
};
type Event = ReturnType<typeof event>;

async function run(
  sales: { appointment: Event; at: Date }[],
  opts: {
    now?: Date;
    quiet?: string[];
    staged?: boolean;
    pastDeadline?: () => boolean;
  } = {},
) {
  const seats = sales.map((sale, i) => ({ id: `seat-${i}`, ...sale }));
  const ring = vi.fn(async (..._args: unknown[]) => undefined);
  const db = {
    bookingStatusHistory: {
      findMany: async () =>
        seats.map((s) => ({ entityId: s.id, createdAt: s.at })),
    },
    appointmentParticipant: { findMany: async () => seats },
    notificationPreference: {
      findMany: async () =>
        (opts.quiet ?? []).map((userId) => ({
          userId,
          quietHoursStart: "20:00",
          quietHoursEnd: "08:00",
          quietHoursTimezone: IST,
        })),
    },
    notificationOutbox: {
      findMany: async (q: { where: { transactionId: { in: string[] } } }) =>
        opts.staged
          ? q.where.transactionId.in.map((transactionId) => ({ transactionId }))
          : [],
    },
  } as unknown as PrismaLike;
  const result = await sendSeatsSoldSummaries({
    db,
    now: opts.now ?? EVENING,
    ring,
    pastDeadline: opts.pastDeadline ?? (() => false),
  });
  const bells = ring.mock.calls.map(([userId, payload, key]) => ({
    userId,
    ...(payload as { subject: string; summary: string; dashboardUrl: string }),
    key,
  }));
  return { bells, result };
}

const PYTHON = event("appt-1", "Intro to Python");

describe("the daily seats-sold bell", () => {
  it("rings the host and the co-host once each, whatever the number of seats", async () => {
    const sales = Array.from({ length: 12 }, () => ({
      appointment: PYTHON,
      at: TODAY_NOON,
    }));
    const { bells, result } = await run(sales);
    expect(result).toEqual({ sent: 2, errors: [] });
    expect(bells.map((b) => b.userId)).toEqual(["host", "cohost"]);
    for (const bell of bells) {
      expect(bell.summary).toBe(
        "12 people joined your webinar Intro to Python today.",
      );
      expect(bell.dashboardUrl).toMatch(/appointments\/appt-1$/);
    }
    expect(bells[0].key).toBe("seats-sold:host:2026-03-10");
  });

  it("gives several events one line each, the best seller first", async () => {
    const { bells } = await run([
      { appointment: PYTHON, at: TODAY_NOON },
      {
        appointment: event("appt-2", "Design basics", "class", []),
        at: TODAY_NOON,
      },
      {
        appointment: event("appt-2", "Design basics", "class", []),
        at: TODAY_NOON,
      },
    ]);
    expect(bells).toHaveLength(2);
    expect(bells.find((b) => b.userId === "host")).toMatchObject({
      subject: "3 people joined your events today",
      summary:
        "Design basics (class): 2 people\nIntro to Python (webinar): 1 person",
    });
    // The co-host hears only of the event they are on.
    expect(bells.find((b) => b.userId === "cohost")?.summary).toBe(
      "1 person joined your webinar Intro to Python today.",
    );
  });

  it("says nothing on a day without a sale", async () => {
    expect((await run([])).bells).toEqual([]);
    expect(
      (await run([{ appointment: PYTHON, at: YESTERDAY_NOON }])).bells,
    ).toEqual([]);
  });

  it("does not ring twice for one day", async () => {
    const sale = [{ appointment: PYTHON, at: TODAY_NOON }];
    expect((await run(sale, { staged: true })).bells).toEqual([]);
  });

  it("waits for the end of quiet hours, then says yesterday", async () => {
    const sale = [{ appointment: PYTHON, at: TODAY_NOON }];
    const quiet = ["host", "cohost"];
    expect((await run(sale, { quiet })).bells).toEqual([]);
    const { bells } = await run(sale, {
      quiet,
      now: new Date("2026-03-11T02:40:00Z"), // 08:10 the next morning
    });
    expect(bells[0]).toMatchObject({
      summary: "1 person joined your webinar Intro to Python yesterday.",
      key: "seats-sold:host:2026-03-10",
    });
  });

  it("closes the day at 20:00 in each recipient's own zone", async () => {
    const abroad = event("appt-3", "Intro to Python", "webinar", [
      person("cohost", "America/New_York"),
    ]);
    // 20:10 in India is mid-morning in New York, where today is still open.
    const { bells } = await run([{ appointment: abroad, at: TODAY_NOON }]);
    expect(bells.map((b) => b.userId)).toEqual(["host"]);
  });

  it("stops at the run's deadline and leaves the rest to the next run", async () => {
    let calls = 0;
    const { result } = await run([{ appointment: PYTHON, at: TODAY_NOON }], {
      pastDeadline: () => calls++ > 0,
    });
    expect(result.sent).toBe(1);
  });
});

it("a summary day is one local day long across a clock change", () => {
  // New York moved its clocks on 8 March 2026.
  const day = closedSummaryDay(
    new Date("2026-03-09T00:30:00Z"),
    "America/New_York",
  );
  expect(day).toEqual({
    day: "2026-03-08",
    isToday: true,
    from: new Date("2026-03-08T01:00:00Z"),
    to: new Date("2026-03-09T00:00:00Z"),
  });
});

it("lists at most ten events", () => {
  const events = Array.from({ length: 12 }, (_, i) => ({
    title: `E${i}`,
    kind: "webinar" as const,
    joined: 1,
  }));
  const lines = seatsSoldText(events, true).summary.split("\n");
  expect(lines).toHaveLength(11);
  expect(lines[10]).toBe("and 2 more events");
});
