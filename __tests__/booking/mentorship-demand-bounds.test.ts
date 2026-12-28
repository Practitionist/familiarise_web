/**
 * @vitest-environment node
 */

/**
 * The two bounds on plan sales. Worked example: an expert in Asia/Kolkata
 * publishes six one-hour weekly slots (Mon–Sat 10:00–11:00) and sells a
 * three-a-week plan. Two sold-but-unplaced plans take all six hours, so the
 * third buyer is refused before paying; an expert-set client limit refuses a
 * new client at the limit but never a buyer who already holds a plan.
 */

import { describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../utils/appointmentlock", async () => {
  const actual = await vi.importActual<
    typeof import("../../utils/appointmentlock")
  >("../../utils/appointmentlock");
  return { ...actual, lockRequestCap: vi.fn() };
});

import {
  assessExpertFeasibility,
  assessFeasibility,
  firstWeekPlaceable,
  readFeasibilitySpans,
  type TimeSpan,
} from "@/lib/booking/feasibility";
import {
  assertPlanClientRoom,
  heldPlanWhere,
  holdsPlanWith,
  planClientsFull,
  readUnplacedPlanSessions,
} from "@/lib/booking/plan-demand";
import { lockExpertPlanSales } from "@/lib/payments/checkout/locks";
import {
  isBusinessErrorCode,
  classifyError,
} from "@/lib/errors/classification/payment-error-classification";
import type { Tx } from "@/lib/prisma";
import { projectRow } from "../fixtures/prisma-projection";
import {
  EventCheckoutBusyError,
  lockRequestCap,
  RequestCapBusyError,
} from "@/utils/appointmentlock";
import {
  buildDeadHoldFilter,
  buildOccupiedAppointmentFilter,
  timeHoldingParticipant,
} from "@/utils/scheduling-engine/occupancyPolicy";
import {
  limitDraftFromInput,
  maxActivePlanClientsSchema,
  parsePlanClientLimitInput,
  shownPlanClientLimit,
} from "@/schemas/plan-clients";
import {
  notPlaceableMessage,
  noRoomMessage,
  mentorshipCheckoutBlocked,
  mentorshipCheckoutBlockedLabel,
} from "@/schemas/plan-feasibility";
import { planClientsLine } from "@/app/dashboard/expert/[expertId]/(features)/settings/sections/BookingRequestsSection";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Monday 2026-11-16 00:00 IST.
const MONDAY = Date.parse("2026-11-15T18:30:00Z");
const NOW = new Date(MONDAY - DAY);
/** One 10:00–11:00 window on each of the first `days` days of the week. */
const hourWindows = (days: number): TimeSpan[] =>
  Array.from({ length: days }, (_, d) => ({
    startMs: MONDAY + d * DAY + 10 * HOUR,
    endMs: MONDAY + d * DAY + 11 * HOUR,
  }));
/** A one-hour buyer's first-week room around other plans' owed sessions. */
const room = (
  windows: TimeSpan[],
  owed: { sessionMinutes: number; count: number; placedStarts?: number[] }[],
  sessionsPerWeek = 3,
) =>
  assessFeasibility({
    windows,
    busy: [],
    zone: "Asia/Kolkata",
    sessionMinutes: 60,
    sessionsPerWeek,
    perDayCap: 1,
    notBeforeMs: MONDAY,
    weeks: 1,
    reservedSessions: owed.map((o) => ({
      fromMs: MONDAY,
      toMs: MONDAY + 7 * DAY,
      zone: "Asia/Kolkata",
      placedStarts: [],
      ...o,
    })),
  }).weeks[0].placeable;

/** A held plan row as `readUnplacedPlanSessions` selects it. */
function plan(placedStarts: number[] = []) {
  return {
    schedulingPeriodStartsAt: new Date(MONDAY),
    schedulingTimezone: "Asia/Kolkata",
    planEndsAt: new Date(MONDAY + 28 * DAY),
    sessionsTotal: 12,
    sessionsPerWeek: 3,
    sessionMinutes: 60,
    sessionsRefunded: 0,
    mentorshipPlan: {
      totalSessions: 12,
      sessionsPerWeek: 3,
      durationInMonths: 1,
      sessionDurationInHours: 1,
    },
    appointment: {
      occurrences: placedStarts.map((startMs) => ({
        startsAt: new Date(startMs),
        endsAt: new Date(startMs + HOUR),
        completionStatus: "SCHEDULED",
        isTentative: false,
        deletedAt: null,
        hostCancelledAt: null,
      })),
    },
  };
}

function fakeDb(rows: unknown[], limit: number | null = null) {
  const findMany = vi.fn().mockResolvedValue(rows);
  const findUnique = vi.fn().mockResolvedValue({ maxActivePlanClients: limit });
  return {
    db: {
      mentorship: { findMany },
      expertProfile: { findUnique },
    } as unknown as Tx,
    findMany,
  };
}

describe("bound 1: checkout counts sold-but-unplaced plans", () => {
  it("refuses the third of three buyers on six weekly hours", () => {
    const threeAWeek = { sessionMinutes: 60, count: 3 };
    expect(room(hourWindows(6), [])).toBe(3);
    expect(room(hourWindows(6), [threeAWeek])).toBe(3);
    expect(room(hourWindows(6), [threeAWeek, threeAWeek])).toBe(0);
  });

  it("never counts room that owed sessions leave too fragmented to use", () => {
    // Seven one-hour windows; another plan owes a 30-minute session each day.
    expect(room(hourWindows(7), [{ sessionMinutes: 30, count: 7 }])).toBe(0);
    expect(room(hourWindows(7), [{ sessionMinutes: 30, count: 4 }])).toBe(3);
  });

  it("keeps both free hours for two plans that can share them, whichever is read first", () => {
    const asha = { sessionMinutes: 60, count: 1 };
    // Bilal already has a session on every day but Monday.
    const bilal = {
      ...asha,
      placedStarts: [1, 2, 3, 4, 5, 6].map((d) => MONDAY + d * DAY + 8 * HOUR),
    };
    expect(room(hourWindows(2), [asha, bilal], 1)).toBe(0);
    expect(room(hourWindows(2), [bilal, asha], 1)).toBe(0);
  });

  it("keeps a two-hour block for the two-hour plan, whichever plan is read first", () => {
    const block = [{ startMs: MONDAY + 10 * HOUR, endMs: MONDAY + 12 * HOUR }];
    const short = { sessionMinutes: 60, count: 1 };
    const long = { sessionMinutes: 120, count: 1 };
    expect(room(block, [short, long], 1)).toBe(0);
    expect(room(block, [long, short], 1)).toBe(0);
  });

  it("keeps a second night's session that starts after a gap", () => {
    // Open 21:00 to 02:00: back to back would be 21:00 and 23:00, both on Monday.
    const night = [{ startMs: MONDAY + 21 * HOUR, endMs: MONDAY + 26 * HOUR }];
    expect(room(night, [{ sessionMinutes: 120, count: 2 }], 1)).toBe(1);
    expect(
      room(
        night,
        [
          { sessionMinutes: 120, count: 2 },
          { sessionMinutes: 60, count: 1 },
        ],
        1,
      ),
    ).toBe(0);
  });

  it("reserves each held plan's unplaced cadence, not its placed sessions", async () => {
    const placedMonday = MONDAY + 10 * HOUR;
    const { db, findMany } = fakeDb([plan(), plan([placedMonday])]);
    const owed = await readUnplacedPlanSessions(db, {
      expertProfileId: "cp-1",
      weekStarts: [MONDAY, MONDAY + 7 * DAY],
      excludeMentorshipIds: ["own-renewed-plan"],
      now: NOW,
    });
    // 3 unplaced, and 3 − 1 placed (which is busy time already) = 2.
    expect(owed).toEqual([
      expect.objectContaining({ count: 3, placedStarts: [] }),
      expect.objectContaining({ count: 2, placedStarts: [placedMonday] }),
    ]);
    expect(owed[0]).toMatchObject({
      fromMs: MONDAY,
      toMs: MONDAY + 7 * DAY,
      sessionMinutes: 60,
    });
    const where = findMany.mock.calls[0][0].where;
    // A renewal is never blocked by the plan it renews.
    expect(where.id).toEqual({ notIn: ["own-renewed-plan"] });
    // A lapsed checkout hold stops counting on its own expiry.
    expect(where.NOT).toEqual({ appointment: buildDeadHoldFilter(NOW) });
  });

  describe("keeps an hour for another plan only where that plan can use it", () => {
    const THURSDAY = MONDAY + 3 * DAY;
    const hours = (from: number, to: number): TimeSpan => ({
      startMs: THURSDAY + from * HOUR,
      endMs: THURSDAY + to * HOUR,
    });
    /** What a one-a-week buyer starting on Monday is offered in week one. */
    async function buyerRoom(open: TimeSpan, held: ReturnType<typeof plan>) {
      const busy = held.appointment.occurrences;
      const db = {
        expertProfile: {
          findUnique: async () => ({
            scheduleType: "CUSTOM",
            availabilityWindowsWeekly: [],
            availabilityWindowsCustom: [
              {
                startsAt: new Date(open.startMs),
                endsAt: new Date(open.endMs),
              },
            ],
          }),
        },
        appointmentOccurrence: { findMany: async () => busy },
        mentorship: {
          findMany: async (args: Record<string, unknown>) => [
            projectRow(held, args),
          ],
        },
      } as unknown as Tx;
      return firstWeekPlaceable(
        await assessExpertFeasibility(
          db,
          {
            expertProfileId: "cp-1",
            zone: "Asia/Kolkata",
            sessionMinutes: 60,
            sessionsPerWeek: 1,
            perDayCap: 1,
            notBeforeMs: MONDAY,
            weeks: 1,
            countBookings: true,
            planDemand: { excludeMentorshipIds: [] },
          },
          NOW,
        ),
      );
    }

    it("sells the hour after the other plan has ended", async () => {
      const ending = { ...plan(), planEndsAt: new Date(THURSDAY) };
      expect(await buyerRoom(hours(18, 19), ending)).toBe(1);
      // A day later the plan still runs on Thursday, so the hour is its own.
      const running = { ...plan(), planEndsAt: new Date(THURSDAY + DAY) };
      expect(await buyerRoom(hours(18, 19), running)).toBe(0);
    });

    it("sells the hour before the other plan starts", async () => {
      const later = {
        ...plan(),
        schedulingPeriodStartsAt: new Date(THURSDAY + DAY),
      };
      expect(await buyerRoom(hours(18, 19), later)).toBe(1);
    });

    it("sells the second hour of a day the other plan already has a session on", async () => {
      const placed = plan([THURSDAY + 18 * HOUR]);
      expect(await buyerRoom(hours(18, 20), placed)).toBe(1);
      expect(await buyerRoom(hours(18, 20), plan())).toBe(1);
      expect(await buyerRoom(hours(18, 19), plan())).toBe(0);
    });

    it("still keeps the hours a placed plan needs on its other days", async () => {
      const placed = plan([THURSDAY - 2 * DAY + 18 * HOUR]);
      expect(await buyerRoom(hours(18, 19), placed)).toBe(0);
    });
  });

  it("counts the hours the expert spends as a learner with someone else as busy", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const db = {
      expertProfile: {
        findUnique: async (args: Record<string, unknown>) =>
          projectRow(
            {
              userId: "expert-user",
              scheduleType: "CUSTOM",
              availabilityWindowsWeekly: [],
              availabilityWindowsCustom: [],
            },
            args,
          ),
      },
      appointmentOccurrence: { findMany },
    } as unknown as Tx;
    await readFeasibilitySpans(
      db,
      "cp-1",
      { fromMs: MONDAY, toMs: MONDAY + DAY },
      NOW,
    );
    expect(findMany.mock.calls[0][0].where.OR).toContainEqual({
      appointment: {
        OR: buildOccupiedAppointmentFilter(),
        participants: { some: timeHoldingParticipant(NOW, "expert-user") },
      },
    });
  });

  it("maps a busy request-cap key to the retried plan-checkout answer", async () => {
    (lockRequestCap as Mock).mockRejectedValueOnce(new RequestCapBusyError());
    await expect(lockExpertPlanSales("cp-1")).rejects.toBeInstanceOf(
      EventCheckoutBusyError,
    );
    expect(
      vi.mocked(lockRequestCap, { deep: true }).mock.calls[0].slice(0, 2),
    ).toEqual(["cp-1", 45_000]);
  });
});

describe("bound 2: an expert-set limit on active plan clients", () => {
  const clients = (...ids: string[]) =>
    ids.map((requestedById) => ({ requestedById }));
  const check = (rows: unknown[], limit: number | null, buyer: string) =>
    assertPlanClientRoom(fakeDb(rows, limit).db, {
      expertProfileId: "cp-1",
      learnerProfileId: buyer,
      now: NOW,
    });

  it("refuses a new client at the limit with a typed, customer-safe 409", async () => {
    const error = await check(clients("a", "b"), 2, "c").catch((e) => e);
    expect(error).toMatchObject({ code: "PLAN_CLIENTS_FULL", httpStatus: 409 });
    expect(isBusinessErrorCode("PLAN_CLIENTS_FULL")).toBe(true);
    expect(classifyError(error).httpStatus).toBe(409);
    expect(error.message).not.toMatch(/[A-Z]{2,}_[A-Z]/);
  });

  it("allows below the limit, with no limit, and a current client's renewal", async () => {
    await expect(check(clients("a", "b"), 3, "c")).resolves.toBeUndefined();
    await expect(check(clients("a", "b"), null, "c")).resolves.toBeUndefined();
    // Lowered below the count: existing clients keep buying, nobody new does.
    await expect(check(clients("a", "b"), 1, "a")).resolves.toBeUndefined();
    await expect(check(clients("a", "b"), 1, "c")).rejects.toMatchObject({
      code: "PLAN_CLIENTS_FULL",
    });
  });

  it("counts distinct buyers whose plan still holds them", async () => {
    const { db, findMany } = fakeDb(clients("a"), 1);
    await expect(planClientsFull(db, "cp-1", NOW)).resolves.toBe(true);
    expect(findMany.mock.calls[0][0]).toMatchObject({
      where: heldPlanWhere("cp-1", NOW),
      distinct: ["requestedById"],
    });
    await expect(planClientsFull(fakeDb([], 1).db, "cp-1", NOW)).resolves.toBe(
      false,
    );
    await expect(
      planClientsFull(fakeDb(clients("a"), null).db, "cp-1", NOW),
    ).resolves.toBe(false);
  });

  it("answers per viewer whether they already hold a plan with the expert", async () => {
    const count = vi.fn().mockResolvedValue(1);
    const db = { mentorship: { count } } as unknown as Tx;
    await expect(holdsPlanWith(db, "cp-1", "user-a", NOW)).resolves.toBe(true);
    expect(count.mock.calls[0][0].where).toEqual({
      ...heldPlanWhere("cp-1", NOW),
      requestedBy: { userId: "user-a" },
    });
  });

  it("checkout's pay button follows the server's per-viewer answer", () => {
    const read = {
      verdict: "ok" as const,
      firstWeekPlaceable: 3,
      sessionsPerWeek: 3,
      notice: null,
      zone: "Asia/Kolkata",
    };
    expect(mentorshipCheckoutBlocked({ ...read, fullyBooked: true })).toBe(
      true,
    );
    // An existing client is answered fullyBooked: false, so they can still pay.
    expect(mentorshipCheckoutBlocked({ ...read, fullyBooked: false })).toBe(
      false,
    );
    expect(mentorshipCheckoutBlocked(null)).toBe(false);
  });

  it("checkout's pay button is off when nothing fits the first week, with the server's sentence", () => {
    const read = {
      verdict: "impossible" as const,
      firstWeekPlaceable: 0,
      sessionsPerWeek: 3,
      notice: null,
      fullyBooked: false,
      zone: "Asia/Kolkata",
    };
    expect(mentorshipCheckoutBlocked(read)).toBe(true);
    expect(mentorshipCheckoutBlockedLabel(read)).toBe(
      "No free time in the first week",
    );
    // A renewal starts at the old plan's end, which this read does not check; the server still refuses.
    expect(mentorshipCheckoutBlocked(read, { renewal: true })).toBe(false);
    expect(
      mentorshipCheckoutBlocked(
        { ...read, fullyBooked: true },
        { renewal: true },
      ),
    ).toBe(true);
    expect(noRoomMessage(read)).toBe(
      "This expert has no free time in the first week of this plan right now. Pick a later start date, or ask them to open more hours.",
    );
    // Single hours may be free, so a longer session names the block it needs.
    const long = { ...read, sessionMinutes: 120 };
    expect(noRoomMessage(long)).toBe(
      "This expert has no free 2-hour block in the first week of this plan right now. Pick a later start date, or ask them to open more hours.",
    );
    expect(mentorshipCheckoutBlockedLabel(long)).toBe(
      "No free 2-hour block in the first week",
    );
    expect(notPlaceableMessage(90)).toContain("no free 1.5-hour block");
    expect(mentorshipCheckoutBlockedLabel({ ...read, fullyBooked: true })).toBe(
      "Fully booked",
    );
  });

  it("checkout's pay button is off when the first week has room but most of the plan does not", () => {
    const read = {
      verdict: "tight" as const,
      firstWeekPlaceable: 1,
      tooLittleRoom: true,
      sessionsPerWeek: 5,
      notice: null,
      fullyBooked: false,
      zone: "Asia/Kolkata",
    };
    expect(mentorshipCheckoutBlocked(read)).toBe(true);
    expect(mentorshipCheckoutBlockedLabel(read)).toBe("Not enough open hours");
    expect(noRoomMessage(read)).toMatch(/^Most of this plan's sessions/);
    expect(noRoomMessage({ ...read, tooLittleRoom: false })).toBeNull();
  });

  it("validates the setting: a whole number of at least 1, or blank for none", () => {
    expect(maxActivePlanClientsSchema.safeParse(5).success).toBe(true);
    expect(maxActivePlanClientsSchema.safeParse(null).success).toBe(true);
    for (const bad of [0, -1, 2.5, 501]) {
      expect(maxActivePlanClientsSchema.safeParse(bad).success).toBe(false);
    }
    expect(parsePlanClientLimitInput("")).toEqual({ ok: true, value: null });
    expect(parsePlanClientLimitInput(" 7 ")).toEqual({ ok: true, value: 7 });
    // Refused with a reason, never rounded or clamped into range.
    const reasons = ["0", "-3", "2.7", "501", "abc"].map((raw) =>
      parsePlanClientLimitInput(raw),
    );
    for (const reason of reasons) {
      expect(reason).toEqual({
        ok: false,
        error: expect.stringContaining("whole number from 1 to 500"),
      });
    }
    // The count line never follows a partial or refused entry.
    expect(shownPlanClientLimit("501", 5)).toBe(5);
    expect(shownPlanClientLimit("1e", 5)).toBe(5);
    expect(shownPlanClientLimit("7", 5)).toBe(7);
    expect(shownPlanClientLimit("", 5)).toBeNull();
    // `1e` in a number input reads as "" with validity.badInput: refused, not "no limit".
    const unreadable = limitDraftFromInput({
      value: "",
      validity: { badInput: true },
    });
    expect(unreadable).toBeNull();
    expect(parsePlanClientLimitInput(unreadable)).toEqual({
      ok: false,
      error: expect.stringContaining("whole number from 1 to 500"),
    });
    expect(shownPlanClientLimit(unreadable, 1)).toBe(1);
    // A truly empty field still means no limit.
    const empty = limitDraftFromInput({
      value: "",
      validity: { badInput: false },
    });
    expect(parsePlanClientLimitInput(empty)).toEqual({ ok: true, value: null });
    expect(shownPlanClientLimit(empty, 1)).toBeNull();
    expect(planClientsLine(3, 5)).toBe("3 of 5 active plan clients");
    expect(planClientsLine(1, null)).toBe("1 active plan client");
  });
});
