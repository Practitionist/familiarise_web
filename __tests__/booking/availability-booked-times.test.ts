/**
 * The booked times the Availability calendar marks: confirmed sessions of the
 * coming seven days that hold the expert's time, by title only, and nothing
 * (not an error page) when the read fails.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findProfile, findOccurrences, report } = vi.hoisted(() => ({
  findProfile: vi.fn(),
  findOccurrences: vi.fn(),
  report: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({
  default: {
    expertProfile: { findUnique: findProfile },
    appointmentOccurrence: { findMany: findOccurrences },
  },
}));
vi.mock("@/lib/observability/report", () => ({ reportSentryError: report }));

import { readBookedTimes } from "@/lib/data/expert-booked-times";

const NOW = new Date("2026-12-25T10:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
  findProfile.mockResolvedValue({ userId: "u-1" });
});

describe("readBookedTimes", () => {
  it("reads confirmed sessions that hold the expert's time over seven days", async () => {
    findOccurrences.mockResolvedValue([
      {
        id: "o-1",
        startsAt: new Date("2026-12-28T04:30:00.000Z"),
        endsAt: new Date("2026-12-28T05:00:00.000Z"),
        appointment: {
          id: "a-1",
          appointmentType: "CONSULTATION",
          consultation: { consultationPlan: { title: "Career chat" } },
          mentorship: null,
          webinar: null,
          class: null,
          trial: null,
          extraOf: null,
        },
      },
    ]);

    await expect(readBookedTimes("cp-1", NOW)).resolves.toEqual([
      {
        id: "o-1",
        title: "Career chat",
        startsAt: "2026-12-28T04:30:00.000Z",
        endsAt: "2026-12-28T05:00:00.000Z",
      },
    ]);

    const query = findOccurrences.mock.calls[0][0];
    expect(query.where).toMatchObject({
      isTentative: false,
      deletedAt: null,
      hostCancelledAt: null,
      endsAt: { gt: NOW },
      startsAt: { lt: new Date("2027-01-01T10:00:00.000Z") },
    });
    // The allocator's own definition of this expert's busy time, co-hosting included.
    const filter = JSON.stringify(query.where.appointment);
    expect(filter).toContain('"collaborators"');
    expect(filter).toContain('"userId":"u-1"');
    expect(query.relationLoadStrategy).toBe("join");
  });

  it("answers null and reports once when the read fails", async () => {
    findOccurrences.mockRejectedValue(new Error("timeout"));
    await expect(readBookedTimes("cp-1", NOW)).resolves.toBeNull();
    expect(report).toHaveBeenCalledTimes(1);
  });
});
