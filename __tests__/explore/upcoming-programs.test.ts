/** @vitest-environment node */
import { beforeEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  class: { findMany: vi.fn() },
  webinar: { findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ default: db }));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));

import { readUpcomingPrograms } from "@/lib/data/upcoming-programs";

const NOW = new Date("2027-01-01T00:00:00Z");
const plan = {
  id: "plan",
  title: "Title",
  subtitle: null,
  imageUrl: null,
  pricePaise: 50_000,
  level: "BEGINNER",
  language: "Hindi",
  maxParticipants: 20,
  expertProfile: null,
};
const appointment = (day: string, participants: number) => ({
  occurrences: [{ startsAt: new Date(day) }],
  _count: { participants },
});

beforeEach(() => vi.clearAllMocks());

it("puts both kinds in one list, soonest first, with the seats that are left", async () => {
  db.class.findMany.mockResolvedValue([
    {
      id: "c1",
      maxParticipants: 12,
      classPlan: { ...plan, totalSessions: 8 },
      appointment: appointment("2027-01-09T04:30:00Z", 9),
    },
  ]);
  db.webinar.findMany.mockResolvedValue([
    {
      id: "w1",
      maxParticipants: null,
      webinarPlan: { ...plan, durationInHours: 1 },
      appointment: appointment("2027-01-05T04:30:00Z", 25),
    },
  ]);

  const list = await readUpcomingPrograms(NOW);

  expect(list.map((p) => [p.id, p.seats, p.seatsLeft])).toEqual([
    ["w1", 20, 0],
    ["c1", 12, 3],
  ]);
  expect(list[1].href).toBe("/explore/programs/plans/classes/plan");
});

it("asks only for listed events with nothing held yet", async () => {
  db.class.findMany.mockResolvedValue([]);
  db.webinar.findMany.mockResolvedValue([]);
  await readUpcomingPrograms(NOW);
  for (const read of [db.class.findMany, db.webinar.findMany]) {
    const { where } = read.mock.calls[0][0];
    expect(where.status).toBe("SCHEDULED");
    expect(where.appointment.occurrences.some.startsAt).toEqual({ gt: NOW });
    expect(where.appointment.occurrences.none.startsAt).toEqual({ lte: NOW });
  }
});
