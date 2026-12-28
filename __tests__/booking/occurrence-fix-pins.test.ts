/**
 * @vitest-environment node
 */

/**
 * Regression pins for the occurrence fixes that landed via PRs #825/#838
 * but whose issues stayed open (#788, #827, #828) plus the #829 cleanup
 * guard. These tests exist so a future refactor that reintroduces any of the
 * four bugs fails CI instead of resurfacing in production:
 *
 *  #788 — mergeConsecutiveSlots fused adjacent availability ROWS, mis-binding
 *         sliced sub-windows to the first row's id while checkout validated
 *         against that one row. #1320 moved checkout to a union-of-rows rule,
 *         so the cross-row merge is now REQUIRED and the pin below asserts the
 *         new invariant: every covering row id rides the merged slot.
 *  #827 — confirmExistingAppointment flipped occurrences confirmed without
 *         checking for an already-confirmed overlapping occurrence (cross-user
 *         double-book). #1554: the roster is AppointmentParticipant, whose
 *         (appointmentId, userId) unique is the re-declared guard, and the
 *         range exclusion on the occurrence rows is the cross-user backstop.
 *  #828 — checkout had no request-level idempotency; the replay helper must
 *         return the original attempt instead of minting a duplicate.
 *  #829 — cleanup-tentative-occurrences deleted by id only, destroying slots whose
 *         capture webhook confirmed them between the scan and the delete.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mergeConsecutiveSlots } from "@/utils/scheduling-engine/intervals";
import { confirmExistingAppointment } from "@/lib/payments/webhooks/handlers";
import { replayByIdempotencyKey } from "@/lib/payments/operations/checkout-replay";
import { reconcileOrphanedConfirmations } from "@/scripts/payments/reconcile-orphaned-confirmations";
import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import {
  notSettledElsewhereWhere,
  unreturnedCaptureWhere,
} from "@/lib/payments/webhooks/auto-refund-marker";
import {
  buildCohostCommitmentFilter,
  buildDeadHoldFilter,
  OCCUPYING_OCCURRENCE_WHERE,
} from "@/utils/scheduling-engine/occupancyPolicy";
import {
  COHOST,
  eventAppointment,
  HOST,
  occupancyDb,
  SESSION,
} from "../fixtures/draft-hold-world";
import type { Row } from "../fixtures/mem-db";

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: { findFirst: vi.fn(), findMany: vi.fn() },
    appointment: { findMany: vi.fn() },
  },
}));
// The #830 sweep's own plumbing; the pin below reads its selector only.
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
vi.mock("../../lib/db/serializable-retry", () => ({
  withSerializableRetry: (fn: () => Promise<unknown>) => fn(),
}));
// handlers.ts pulls heavy transitive deps; stub everything the confirm path
// doesn't exercise.
vi.mock("../../lib/email", () => ({
  sendPaymentSuccessEmail: vi.fn(),
  sendPaymentFailedEmail: vi.fn(),
}));
vi.mock("../../lib/payments/payouts", () => ({
  createEarningsFromPayment: vi.fn(),
}));
vi.mock("../../lib/novu", () => ({
  notifyPaymentSuccess: vi.fn(),
  notifyPaymentFailed: vi.fn(),
  notifyAppointmentBooked: vi.fn(),
}));
vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: vi.fn(),
  qualifyReferralOnFirstBooking: vi.fn(),
}));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));
vi.mock("@sentry/core", async () => ({
  ...(await vi.importActual<typeof import("@sentry/core")>("@sentry/core")),
  addBreadcrumb: vi.fn(),
}));
vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemError = vi.fn().mockResolvedValue(undefined);
  return {
    recordSystemError,
    recordSystemErrorSafe: recordSystemError,
  };
});

import prisma from "../../lib/prisma";
import { addBreadcrumb as addBreadcrumbFn } from "@sentry/core";
import { reportSentryError } from "../../lib/observability/report";
import { recordSystemError } from "../../lib/enterprise/system-events";

const mockPaymentFindFirst = (
  prisma as unknown as { payment: { findFirst: Mock } }
).payment.findFirst;
const mockSystemError = recordSystemError as Mock;
const addBreadcrumb = addBreadcrumbFn as Mock;

beforeEach(() => vi.clearAllMocks());

// ---------------------------------------------------------------------------
// #788 — same-source merge guard
// ---------------------------------------------------------------------------
describe("#788 → #1320 — mergeConsecutiveSlots merges across rows and keeps every covering id", () => {
  const base = {
    isAllocated: false,
    localStartTime: "x",
    localEndTime: "x",
    slotId: "s",
  };
  const rowA = {
    ...base,
    availabilityWindowId: "row-A",
    startsAt: "2026-06-26T14:00:00.000Z",
    endsAt: "2026-06-26T15:00:00.000Z",
  };
  const rowB = {
    ...base,
    availabilityWindowId: "row-B",
    startsAt: "2026-06-26T15:00:00.000Z",
    endsAt: "2026-06-26T16:00:00.000Z",
  };

  it("merges adjacent slots from DIFFERENT rows and carries both ids (#1320)", () => {
    const merged = mergeConsecutiveSlots([rowA, rowB] as never);
    expect(merged).toHaveLength(1);
    expect(merged[0].endsAt).toBe("2026-06-26T16:00:00.000Z");
    // The first row's id stays for compatibility; the mis-bind #788 feared is
    // harmless now that checkout validates the window against the union of
    // the expert's rows, and the full set is available to any reader.
    expect(merged[0].availabilityWindowId).toBe("row-A");
    expect(merged[0].availabilityWindowIds).toEqual(["row-A", "row-B"]);
  });

  it("still merges adjacent sub-windows of the SAME row (the trial use case)", () => {
    const sameRowB = { ...rowB, availabilityWindowId: "row-A" };
    const merged = mergeConsecutiveSlots([rowA, sameRowB] as never);
    expect(merged).toHaveLength(1);
    expect(merged[0].endsAt).toBe("2026-06-26T16:00:00.000Z");
  });
});

// ---------------------------------------------------------------------------
// #827 — confirm-time double-booking guard
// ---------------------------------------------------------------------------
describe("#827 — confirmExistingAppointment first-confirmed-wins", () => {
  function mockTx(opts: {
    conflict: boolean;
    alreadyRecorded?: boolean;
    /** A trial's appointment hangs off neither a consultation nor a mentorship. */
    trial?: boolean;
    /** The expert selling the consultation, when the case reads their co-host seats. */
    sellerProfileId?: string;
    /** The users holding a live seat on the booking being paid for. */
    roster?: string[];
    /** The learner confirmed this booking over a class or webinar seat. */
    seatClashConfirmed?: boolean;
  }) {
    const slotUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const slotFindMany = vi.fn().mockResolvedValue([
      {
        id: "slot-1",
        startsAt: new Date("2036-06-26T15:00:00Z"),
        endsAt: new Date("2036-06-26T16:00:00Z"),
      },
    ]);
    const conflictFindFirst = vi
      .fn()
      .mockResolvedValue(
        opts.conflict ? { id: "slot-other", appointmentId: "appt-2" } : null,
      );
    const trialUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    return {
      slotUpdateMany,
      slotFindMany,
      conflictFindFirst,
      trialUpdateMany,
      tx: {
        $executeRaw: vi.fn().mockResolvedValue(0),
        trial: {
          findUnique: vi.fn().mockResolvedValue(null),
          updateMany: trialUpdateMany,
        },
        expertProfile: { findUnique: vi.fn().mockResolvedValue(null) },
        appointmentParticipant: {
          createMany: vi.fn().mockResolvedValue({ count: 1 }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          // #1554 — the roster read: both parties hold a live seat.
          findMany: vi.fn().mockResolvedValue(
            (opts.roster ?? ["booker", "expert"]).map((userId) => ({
              userId,
              role: userId === "booker" ? "LEARNER" : "EXPERT",
            })),
          ),
        },
        appointment: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUnique: vi.fn().mockResolvedValue({
            id: "appt-1",
            consultation: opts.trial
              ? null
              : {
                  id: "c1",
                  consultationPlan: opts.sellerProfileId
                    ? { expertProfileId: opts.sellerProfileId }
                    : undefined,
                },
            mentorship: null,
            webinar: null,
            class: null,
            trial: opts.trial
              ? { id: "t1", expertProfileId: "trial-expert" }
              : null,
          }),
        },
        appointmentOccurrence: {
          findMany: slotFindMany,
          findFirst: conflictFindFirst,
          updateMany: slotUpdateMany,
          // The hold release on a capture after the session started.
          updateManyAndReturn: vi.fn().mockResolvedValue([]),
        },
        systemEvent: {
          findFirst: vi
            .fn()
            .mockResolvedValue(opts.alreadyRecorded ? { id: "se-1" } : null),
        },
        // #1846 SM-B13 — the capture's consultation CAS now appends history.
        bookingStatusHistory: {
          create: vi.fn().mockResolvedValue({}),
          findFirst: vi
            .fn()
            .mockResolvedValue(opts.seatClashConfirmed ? { id: "h-1" } : null),
        },
        consultation: {
          update: vi.fn().mockResolvedValue({}),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUnique: vi.fn().mockResolvedValue({
            id: "c1",
            status: "APPROVED_PENDING_PAYMENT",
          }),
        },
      } as never,
    };
  }

  it("refuses to confirm a capture that lands after the first session started (late-capture refund)", async () => {
    const m = mockTx({ conflict: false });
    m.slotFindMany.mockResolvedValue([
      {
        id: "slot-1",
        startsAt: new Date(Date.now() - 5 * 60_000),
        endsAt: new Date(Date.now() + 55 * 60_000),
      },
    ]);
    const result = await confirmExistingAppointment(m.tx, "appt-1", "booker");
    expect(result).toEqual({
      capturedAfterTerminal: true,
      sessionStarted: true,
    });
    // Closing the request and releasing its hold is pinned on real
    // Postgres (approval-pay-window.db.test.ts); here: nothing confirms.
    expect(m.slotUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { isTentative: false } }),
    );
    expect(mockSystemError).toHaveBeenCalledWith(
      expect.objectContaining({ category: "PAYMENT" }),
    );
  });

  it("cancels a trial whose session already started, so no re-drive leaves it holding", async () => {
    const m = mockTx({ conflict: false, trial: true });
    await expect(
      confirmExistingAppointment(m.tx, "appt-1", "booker", {
        now: new Date("2036-06-26T15:05:00Z"),
      }),
    ).resolves.toMatchObject({
      sessionStarted: true,
      trialClosed: expect.anything(),
    });
    expect(m.trialUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "CANCELLED" }),
      }),
    );
  });

  it("blocks confirmation (occurrences stay tentative) when an overlapping confirmed occurrence exists", async () => {
    const m = mockTx({ conflict: true });
    await confirmExistingAppointment(m.tx, "appt-1", "booker");
    expect(m.slotUpdateMany).not.toHaveBeenCalled();
    // The guard keys on every live seat on the booking, read from
    // AppointmentParticipant: the payer's own other booking at this time is a conflict too.
    expect(m.conflictFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isTentative: false,
          appointment: {
            AND: expect.arrayContaining([
              {
                OR: [
                  {
                    participants: {
                      some: expect.objectContaining({
                        userId: { in: ["booker", "expert"] },
                        status: { in: ["HELD", "CONFIRMED", "ATTENDED"] },
                      }),
                    },
                  },
                ],
              },
            ]),
          },
        }),
      }),
    );
    expect(mockSystemError).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "PAYMENT",
        context: expect.objectContaining({
          conflictingAppointmentId: "appt-2",
        }),
      }),
    );
  });

  it("blocks a capture when the payer booked another expert for the same time during the hold", async () => {
    const m = mockTx({ conflict: false });
    // Only the payer's own seat matches: their other booking at this time.
    m.conflictFindFirst.mockImplementation(
      async (args: { where: { appointment: object } }) =>
        JSON.stringify(args.where.appointment).includes('"booker"')
          ? { id: "slot-elsewhere", appointmentId: "appt-other-expert" }
          : null,
    );
    await expect(
      confirmExistingAppointment(m.tx, "appt-1", "booker"),
    ).resolves.toEqual({
      capturedAfterTerminal: false,
      doubleBookingBlocked: true,
    });
    expect(m.slotUpdateMany).not.toHaveBeenCalled();
  });

  it("sends one Sentry event per blocked appointment, not one per re-drive", async () => {
    await confirmExistingAppointment(
      mockTx({ conflict: true }).tx,
      "appt-1",
      "booker",
    );
    for (let tick = 0; tick < 2; tick++) {
      await confirmExistingAppointment(
        mockTx({ conflict: true, alreadyRecorded: true }).tx,
        "appt-1",
        "booker",
      );
    }
    // One event per blocked appointment: the error captured with its finding,
    // carrying the conflict as a breadcrumb instead of a second warning event.
    expect(reportSentryError).not.toHaveBeenCalled();
    expect(mockSystemError).toHaveBeenCalledTimes(1);
    expect(addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "payments",
        message: "CONFIRMATION_BLOCKED_DOUBLE_BOOKING",
        data: expect.objectContaining({
          appointmentId: "appt-1",
          conflictingAppointmentId: "appt-2",
          slotId: "slot-1",
        }),
      }),
    );
    expect(addBreadcrumb.mock.invocationCallOrder[0]).toBeLessThan(
      mockSystemError.mock.invocationCallOrder[0],
    );
  });

  describe("against a draft class's session", () => {
    const TWO_HOURS_ON = new Date(SESSION.endsAt.getTime() + 3_600_000);
    /** A consultation paid for at `startsAt`, its conflict read answered from `appointments` by its own where. */
    const capture = async (
      appointments: Row[],
      opts: {
        sellerProfileId: string;
        roster: string[];
        seatClashConfirmed?: boolean;
      },
      startsAt = SESSION.startsAt,
    ) => {
      const m = mockTx({ conflict: false, ...opts });
      m.slotFindMany.mockResolvedValue([
        {
          id: "slot-1",
          startsAt,
          endsAt: new Date(startsAt.getTime() + 3_600_000),
        },
      ]);
      m.conflictFindFirst.mockImplementation(
        occupancyDb(appointments).appointmentOccurrence.findFirst,
      );
      const result = await confirmExistingAppointment(m.tx, "appt-1", "booker");
      return { result, confirmed: m.slotUpdateMany.mock.calls.length > 0 };
    };
    const placed = () =>
      eventAppointment({ cohostProfileIds: [COHOST.profileId] });
    const tentative = () =>
      eventAppointment({
        cohostProfileIds: [COHOST.profileId],
        sessions: [{ isTentative: true }],
      });
    const COHOST_SELLS = {
      sellerProfileId: COHOST.profileId,
      roster: ["booker", COHOST.userId],
    };
    const HOST_BUYS = {
      sellerProfileId: "another-expert",
      roster: [HOST.userId, "expert"],
    };
    const HOST_SELLS = {
      sellerProfileId: HOST.profileId,
      roster: ["booker", HOST.userId],
    };

    it.each([
      ["the seller is an accepted co-host of the draft", COHOST_SELLS],
      ["the buyer is the draft's host", HOST_BUYS],
    ])("blocks the capture when %s", async (_who, opts) => {
      await expect(capture([placed()], opts)).resolves.toEqual({
        result: { capturedAfterTerminal: false, doubleBookingBlocked: true },
        confirmed: false,
      });
    });

    it.each([
      ["the seller co-hosts it", COHOST_SELLS],
      ["the buyer hosts it", HOST_BUYS],
    ])(
      "confirms over a draft whose sessions are tentative when %s",
      async (_who, opts) => {
        const { result, confirmed } = await capture([tentative()], opts);
        expect(result.doubleBookingBlocked).toBeUndefined();
        expect(confirmed).toBe(true);
      },
    );

    describe("a class the learner has a seat in", () => {
      const seated = () => {
        const event = eventAppointment({
          status: "SCHEDULED",
          cohostProfileIds: [COHOST.profileId],
        });
        (event.participants as Row[]).push({
          userId: "booker",
          role: "LEARNER",
          status: "CONFIRMED",
          payment: null,
        });
        return event;
      };
      const ELSEWHERE = {
        sellerProfileId: "other-profile",
        roster: ["booker", "other-expert"],
      };

      it.each([
        ["confirms once they agreed to the overlap", ELSEWHERE, true, true],
        ["refunds when they never agreed", ELSEWHERE, false, false],
        ["refunds when the expert hosts that class", HOST_SELLS, true, false],
        ["refunds when the expert co-hosts it", COHOST_SELLS, true, false],
      ])("%s", async (_what, seller, seatClashConfirmed, confirms) => {
        const { result, confirmed } = await capture([seated()], {
          ...seller,
          seatClashConfirmed,
        });
        expect(confirmed).toBe(confirms);
        expect(result.doubleBookingBlocked).toBe(confirms ? undefined : true);
      });
    });

    it("confirms the host's booking on a time their draft does not hold", async () => {
      const { result, confirmed } = await capture(
        [placed()],
        HOST_SELLS,
        TWO_HOURS_ON,
      );
      expect(result.doubleBookingBlocked).toBeUndefined();
      expect(confirmed).toBe(true);
    });
  });

  it("confirms normally when no overlap exists", async () => {
    const m = mockTx({ conflict: false });
    await confirmExistingAppointment(m.tx, "appt-1", "booker");
    expect(m.slotUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { isTentative: false } }),
    );
    expect(mockSystemError).not.toHaveBeenCalled();
  });

  // FAMILIARISE_WEB-46 — a reschedule releases a row IN PLACE (isTentative +
  // RESCHEDULED). The sweep re-selected such appointments every tick, the
  // confirm re-checked and re-flipped the dead row, and the guard recorded
  // the same lost race once per tick. Every isTentative read now carries the
  // shared live fragment, and the system error is recorded once per appointment.
  it("ignores a rescheduled-away row at every isTentative read and records a lost race once (FAMILIARISE_WEB-46)", async () => {
    expect(liveOccurrenceWhere).toEqual({
      deletedAt: null,
      completionStatus: { notIn: expect.arrayContaining(["RESCHEDULED"]) },
    });
    const live = expect.objectContaining(liveOccurrenceWhere);

    const m = mockTx({ conflict: false });
    await confirmExistingAppointment(m.tx, "appt-1", "booker");
    expect(m.slotFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: live }),
    );
    expect(m.slotUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: live, data: { isTentative: false } }),
    );

    const blocked = mockTx({ conflict: true, alreadyRecorded: true });
    await confirmExistingAppointment(blocked.tx, "appt-1", "booker");
    expect(blocked.slotUpdateMany).not.toHaveBeenCalled();
    expect(mockSystemError).not.toHaveBeenCalled();

    const paymentFindMany = (
      prisma as unknown as { payment: { findMany: Mock } }
    ).payment.findMany;
    paymentFindMany.mockResolvedValue([]);
    (
      prisma as unknown as { appointment: { findMany: Mock } }
    ).appointment.findMany.mockResolvedValue([]);
    await reconcileOrphanedConfirmations();
    expect(paymentFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          appointment: { occurrences: { some: live } },
          // A capture returned, on its way back or disputed is never re-driven into a booking.
          AND: [notSettledElsewhereWhere, unreturnedCaptureWhere],
        }),
      }),
    );
  });

  // #1861 L1 — a capture on a lapsed hold also yields to a live foreign hold
  // (checkout step 1's predicate); only the widened query can see Bob's hold.
  it("blocks an expired-hold capture against a live foreign hold, and confirms it when the slot is free (#1861)", async () => {
    const now = new Date("2036-06-26T14:40:00Z");
    const bobsHold = async (args: { where: { OR?: unknown } }) =>
      args.where.OR ? { id: "slot-bob", appointmentId: "appt-bob" } : null;

    const lost = mockTx({ conflict: false });
    lost.conflictFindFirst.mockImplementation(bobsHold);
    await expect(
      confirmExistingAppointment(lost.tx, "appt-1", "booker", {
        holdExpired: true,
        now,
      }),
    ).resolves.toEqual({
      capturedAfterTerminal: false,
      doubleBookingBlocked: true,
    });
    expect(lost.slotUpdateMany).not.toHaveBeenCalled();
    expect(lost.conflictFindFirst.mock.calls[0][0].where.OR).toEqual([
      { isTentative: false, ...OCCUPYING_OCCURRENCE_WHERE },
      {
        isTentative: true,
        ...OCCUPYING_OCCURRENCE_WHERE,
        appointmentId: { not: "appt-1" },
        appointment: { NOT: buildDeadHoldFilter(now) },
      },
    ]);

    const free = mockTx({ conflict: false });
    await confirmExistingAppointment(free.tx, "appt-1", "booker", {
      holdExpired: true,
      now,
    });
    expect(free.slotUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { isTentative: false } }),
    );
  });

  // A trial's host is read off the trial itself, not a plan.
  it("re-checks a trial hold like a consultation: a confirmed session blocks it in its window, a live hold past it", async () => {
    const now = new Date("2036-06-26T14:50:00Z");
    const inWindow = mockTx({ conflict: true, trial: true });
    await expect(
      confirmExistingAppointment(inWindow.tx, "appt-1", "booker", { now }),
    ).resolves.toMatchObject({
      capturedAfterTerminal: false,
      doubleBookingBlocked: true,
    });
    // The same commit ends the trial, whichever door asked for the confirmation.
    expect(inWindow.trialUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          status: "CANCELLED",
          pendingPaymentUrl: null,
          paymentDueAt: null,
        },
      }),
    );
    expect(inWindow.slotUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { isTentative: false } }),
    );
    const [{ where }] = inWindow.conflictFindFirst.mock.calls[0];
    expect(where).toMatchObject({
      isTentative: false,
      ...OCCUPYING_OCCURRENCE_WHERE,
    });
    // The expert's co-host seats count, not only the two seats on the trial.
    expect(where.appointment.AND[1].OR).toEqual(
      expect.arrayContaining(buildCohostCommitmentFilter("trial-expert")),
    );

    const lapsed = mockTx({ conflict: true, trial: true });
    await confirmExistingAppointment(lapsed.tx, "appt-1", "booker", {
      holdExpired: true,
      now,
    });
    expect(lapsed.conflictFindFirst.mock.calls[0][0].where.OR).toEqual([
      { isTentative: false, ...OCCUPYING_OCCURRENCE_WHERE },
      {
        isTentative: true,
        ...OCCUPYING_OCCURRENCE_WHERE,
        appointmentId: { not: "appt-1" },
        appointment: { NOT: buildDeadHoldFilter(now) },
      },
    ]);

    const free = mockTx({ conflict: false, trial: true });
    await expect(
      confirmExistingAppointment(free.tx, "appt-1", "booker", {
        holdExpired: true,
        now,
      }),
    ).resolves.toEqual({ capturedAfterTerminal: false });
    expect(free.slotUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { isTentative: false } }),
    );
  });
});

// ---------------------------------------------------------------------------
// #855 — capture-after-cancel signals Phase 2 to auto-refund
// ---------------------------------------------------------------------------
describe("#855 — capturedAfterTerminal signal on a cancelled booking", () => {
  function mockTx(consultationStatus: string, casCount: number) {
    return {
      expertProfile: { findUnique: vi.fn().mockResolvedValue(null) },
      // #1846 SM-B13 — the capture's consultation CAS now appends history.
      bookingStatusHistory: { create: vi.fn().mockResolvedValue({}) },
      appointmentParticipant: {
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findMany: vi
          .fn()
          .mockResolvedValue([{ userId: "booker" }, { userId: "expert" }]),
      },
      appointment: {
        findUnique: vi.fn().mockResolvedValue({
          id: "appt-1",
          consultation: { id: "c1" },
          mentorship: null,
          webinar: null,
          class: null,
        }),
      },
      appointmentOccurrence: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "slot-1",
            startsAt: new Date("2036-06-26T15:00:00Z"),
            endsAt: new Date("2036-06-26T16:00:00Z"),
          },
        ]),
        findFirst: vi.fn().mockResolvedValue(null), // no #827 overlap
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      consultation: {
        update: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn().mockResolvedValue({ count: casCount }),
        findUnique: vi
          .fn()
          .mockResolvedValue({ id: "c1", status: consultationStatus }),
      },
    } as never;
  }

  it("flags capturedAfterTerminal + records refund-needed when the consultation is CANCELLED", async () => {
    const tx = mockTx("CANCELLED", 0);
    const result = await confirmExistingAppointment(tx, "appt-1", "booker");
    expect(result.capturedAfterTerminal).toBe(true);
    expect(mockSystemError).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "PAYMENT",
        err: expect.objectContaining({
          message: "CAPTURE_AFTER_TERMINAL_STATE",
        }),
      }),
    );
  });

  it("does not flag a normal APPROVED_PENDING_PAYMENT → APPROVED confirmation", async () => {
    const tx = mockTx("APPROVED_PENDING_PAYMENT", 1);
    const result = await confirmExistingAppointment(tx, "appt-1", "booker");
    expect(result.capturedAfterTerminal).toBe(false);
    expect(mockSystemError).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #828 — idempotent checkout replay
// ---------------------------------------------------------------------------
describe("#828 — replayByIdempotencyKey returns the original attempt", () => {
  it("replays a PENDING Razorpay attempt with the original order id", async () => {
    mockPaymentFindFirst.mockResolvedValue({
      paymentIntent: "order_original",
      paymentStatus: "PENDING",
      paymentGateway: "RAZORPAY",
      amountPaise: BigInt(50000),
      currency: "INR",
      appointmentId: "appt-1",
      isMockPayment: false,
    });
    const res = await replayByIdempotencyKey("user-1", "ck_abc12345", "fp");
    const body = await (res as Response).json();
    expect(body.reused).toBe(true);
    expect(body.orderId).toBe("order_original");
    // scoped to the caller — a guessed key can't read another user's payment
    expect(mockPaymentFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { clientIdempotencyKey: "ck_abc12345", userId: "user-1" },
      }),
    );
  });

  it("replays a SUCCEEDED attempt as already-completed", async () => {
    mockPaymentFindFirst.mockResolvedValue({
      paymentIntent: "order_x",
      paymentStatus: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
      amountPaise: BigInt(50000),
      currency: "INR",
      appointmentId: "appt-1",
      isMockPayment: false,
      description: null,
      refundOwedKey: null,
      refunds: [],
      // The buyer's seat on the booking is live.
      appointment: { deletedAt: null, participants: [{ id: "seat-1" }] },
    });
    const res = await replayByIdempotencyKey("user-1", "ck_abc12345", "fp");
    const body = await (res as Response).json();
    expect(body.reused).toBe(true);
    expect(body.skipPayment).toBe(true);
  });

  it("409s a terminal attempt so the client mints a fresh key", async () => {
    mockPaymentFindFirst.mockResolvedValue({
      paymentIntent: "order_x",
      paymentStatus: "FAILED",
      paymentGateway: "RAZORPAY",
      amountPaise: BigInt(50000),
      currency: "INR",
      appointmentId: null,
      isMockPayment: false,
    });
    const res = await replayByIdempotencyKey("user-1", "ck_abc12345", "fp");
    expect((res as Response).status).toBe(409);
  });

  it("409s a PENDING attempt on a gateway with no implementation", async () => {
    mockPaymentFindFirst.mockResolvedValue({
      paymentIntent: "cs_test_x",
      paymentStatus: "PENDING",
      paymentGateway: "STRIPE",
      amountPaise: BigInt(50000),
      currency: "INR",
      appointmentId: null,
      isMockPayment: false,
    });
    const res = await replayByIdempotencyKey("user-1", "ck_abc12345", "fp");
    expect((res as Response).status).toBe(409);
  });

  it("returns null for an unknown key (fresh attempt proceeds)", async () => {
    mockPaymentFindFirst.mockResolvedValue(null);
    await expect(
      replayByIdempotencyKey("user-1", "ck_unknown", "fp"),
    ).resolves.toBeNull();
  });
});
