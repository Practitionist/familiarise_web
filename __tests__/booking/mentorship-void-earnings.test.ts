/**
 * @vitest-environment node
 */

/**
 * A mentorship's voids never hold its earnings: the plan's earnings release
 * per delivered tranche, and the money a void is owed is settled at plan end
 * or by the cancel quote, so an unsettled void holds the plan's completion
 * instead. Consultation, class and webinar misses still hold their earnings.
 * And once a plan has ended, ops cannot void one of its sessions, because
 * nothing would ever settle it.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: (_id: string, fn: () => unknown) => fn(),
}));

import { EARNINGS_HOLDING_MISS, UNSETTLED_MISS } from "@/lib/booking/misses";
import { RELEASABLE_PAYMENT } from "@/scripts/earnings/release-earnings";
import { setSessionOutcome } from "@/lib/backoffice/session-outcomes";
import type { Tx } from "@/lib/prisma";

describe("mentorship misses do not hold earnings", () => {
  it("the earnings-holding miss is an unsettled miss off a mentorship", () => {
    expect(EARNINGS_HOLDING_MISS).toEqual({
      ...UNSETTLED_MISS,
      appointment: { mentorshipId: null },
    });
  });

  it("release-earnings gates on the earnings-holding miss, not every miss", () => {
    expect(JSON.stringify(RELEASABLE_PAYMENT)).toContain(
      JSON.stringify({ none: EARNINGS_HOLDING_MISS }),
    );
    expect(JSON.stringify(RELEASABLE_PAYMENT)).not.toContain(
      JSON.stringify({ none: UNSETTLED_MISS }),
    );
  });

  it("mentorship auto-complete waits for unsettled misses and undecided sessions, like the event arms", () => {
    const source = fs.readFileSync(
      path.join(
        process.cwd(),
        "scripts/appointments/auto-complete-appointments.ts",
      ),
      "utf8",
    );
    const mentorshipArm = source.slice(
      source.indexOf("const mentorshipsToComplete"),
      source.indexOf("include:", source.indexOf("const mentorshipsToComplete")),
    );
    expect(mentorshipArm).toContain("endedAndSettled(bufferTime)");
  });
});

describe("ops overturn to VOIDED on a plan", () => {
  const NOW = new Date("2026-06-01T00:00:00Z");
  const unstamp = vi.fn(async function (_args: unknown) {
    return { count: 1 };
  });
  const unstampOrg = vi.fn(async function (_args: unknown) {
    return { count: 1 };
  });
  // 4 sessions at 1 a week: the void leaves the second cycle undelivered.
  const session = (completionStatus: string, day: number) => ({
    startsAt: new Date(Date.UTC(2026, 4, day, 10)),
    endsAt: new Date(Date.UTC(2026, 4, day, 11)),
    completionStatus,
    isTentative: false,
    deletedAt: null,
  });
  function txFor(planStatus: string) {
    return {
      // The plan's advisory lock, taken before the void re-reads its sessions.
      $executeRaw: async () => 1,
      // The lock on the plan's payments.
      $queryRaw: async () => [],
      appointment: {
        findUnique: async () => ({
          payments: [{ id: "pay-1" }],
          mentorship: {
            status: planStatus,
            sessionsTotal: 4,
            sessionsPerWeek: 1,
            sessionsRefunded: 0,
            schedulingPeriodStartsAt: new Date("2026-04-24T00:00:00Z"),
            schedulingTimezone: "UTC",
            planEndsAt: null,
            mentorshipPlan: {
              totalSessions: 4,
              sessionsPerWeek: 1,
              durationInMonths: 1,
            },
          },
          occurrences: [session("COMPLETED", 1), session("VOIDED", 8)],
        }),
      },
      // One tenured payee, so the re-dated tranche takes no new-expert days.
      expertEarnings: {
        updateMany: unstamp,
        // The read of released shares (its `AND`) finds none.
        findMany: async ({ where }: { where: object }) =>
          "AND" in where ? [] : [{ expertProfileId: "cp-1" }],
        findFirst: async () => ({ createdAt: new Date("2020-01-01") }),
        aggregate: async () => ({
          _sum: { expertSharePaise: 9e9, refundedSharePaise: 0 },
        }),
      },
      organizationEarnings: {
        findMany: async () => [],
        updateMany: unstampOrg,
      },
      appointmentOccurrence: {
        findUnique: async () => ({
          id: "occ-1",
          appointmentId: "apt-1",
          ordinal: 3,
          startsAt: new Date("2026-05-01T10:00:00Z"),
          endsAt: new Date("2026-05-01T11:00:00Z"),
          completionStatus: "COMPLETED",
          outcome: "HELD",
          seatsSettledAt: null,
          deletedAt: null,
          isTentative: false,
          appointment: { classId: null, mentorship: { status: planStatus } },
        }),
        findMany: async () => [],
        updateManyAndReturn: async () => [
          { id: "occ-1", appointmentId: "apt-1" },
        ],
      },
      bookingStatusHistory: { create: async () => ({}) },
    } as unknown as Tx;
  }

  it.each(["COMPLETED", "CANCELLED", "EXPIRED"])(
    "is refused once the plan is %s",
    async (status) => {
      await expect(
        setSessionOutcome(txFor(status), {
          occurrenceId: "occ-1",
          outcome: "PLATFORM_OUTAGE",
          actorUserId: "ops-1",
          now: NOW,
        }),
      ).rejects.toMatchObject({ code: "PLAN_SETTLED" });
    },
  );

  it("un-stamps the tranche and the organisation earning a live plan's voided session un-delivers, and dates the first from the session left", async () => {
    await setSessionOutcome(txFor("APPROVED"), {
      occurrenceId: "occ-1",
      outcome: "PLATFORM_OUTAGE",
      actorUserId: "ops-1",
      now: NOW,
    });
    expect(unstamp).toHaveBeenCalledWith({
      where: expect.objectContaining({
        paymentId: { in: ["pay-1"] },
        cycleOrdinal: { gt: 0 },
        holdUntilAt: { not: null },
      }),
      data: { holdUntilAt: null },
    });
    expect(unstamp).toHaveBeenCalledWith({
      where: expect.objectContaining({ cycleOrdinal: { in: [0] } }),
      data: { holdUntilAt: new Date(Date.UTC(2026, 4, 8, 11)) },
    });
    expect(unstampOrg).toHaveBeenCalledWith({
      where: expect.objectContaining({
        paymentId: { in: ["pay-1"] },
        holdUntilAt: { not: null },
      }),
      data: { holdUntilAt: null },
    });
  });
});
