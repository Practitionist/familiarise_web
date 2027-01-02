/**
 * @vitest-environment node
 */

/**
 * Cancellation is a whole-booking act. #1554 — a booking is ONE Appointment
 * row: the wrapper checkout created carries the Payment and the frozen terms,
 * and every held session is an occurrence row on it.
 *
 * Before the reset a mentorship was a slot-less placeholder plus one
 * Appointment per session, and reading the payment off "the appointment we
 * were handed" found nothing, so cancelling a paid mentorship refunded
 * NOTHING. The tier had the matching defect: it read the earliest slot of that
 * one appointment, COMPLETED sessions included.
 *
 * Pinned here:
 *  - the ref resolves to the one wrapper, by id when the caller has it
 *  - the tier reads the earliest UNDELIVERED occurrence of the booking
 *  - already-delivered sessions are counted, so the caller can refuse to guess
 *    a proration rule (#1006)
 *  - the "several payments" alarm is per payer, since a class wrapper carries
 *    one Payment per attendee
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockAppointmentFindFirst = vi.hoisted(() => vi.fn());
const mockRecordSystemError = vi.hoisted(() => vi.fn());
const mockRescheduleFindMany = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => [] as unknown[]),
);

const mockOccurrenceFindMany = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => [] as unknown[]),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findFirst: (...a: unknown[]) => mockAppointmentFindFirst(...a),
    },
    // No session was released by a reschedule or refunded on its own.
    appointmentOccurrence: {
      findMany: (...a: unknown[]) => mockOccurrenceFindMany(...a),
    },
    rescheduleRequest: {
      findMany: (...a: unknown[]) => mockRescheduleFindMany(...a),
    },
    refund: { findMany: async () => [] },
  },
}));

vi.mock("../../lib/enterprise/system-events", () => {
  return {
    recordSystemError: (...a: unknown[]) => mockRecordSystemError(...a),
    recordSystemErrorSafe: (...a: unknown[]) => mockRecordSystemError(...a),
  };
});

import {
  PLATFORM_DEFAULT_TERMS,
  quoteBookingRefund,
} from "@/lib/payments/operations/cancellation-policy";
import {
  bookingAppointmentFilter,
  resolveBookingRefundContext,
} from "../../lib/booking/cancellation-scope";

const HOUR = 3_600_000;
const WRAPPER = "appt-wrapper";

function hoursFromNow(h: number) {
  return new Date(Date.now() + h * HOUR);
}

/** A stored policy version, in the shape `POLICY_TERMS_INCLUDE` selects. */
function policyRow(
  id: string,
  tiers: { hoursBefore: number; refundBps: number }[],
) {
  return {
    id,
    organizationId: null,
    version: 1,
    expertInitiatedBps: 10_000,
    tiers,
  };
}

/**
 * A mentorship mid-plan: session 1 delivered, sessions 2 and 3 still owed,
 * the money on the one wrapper they all hang off.
 */
function mentorshipRow() {
  return {
    id: WRAPPER,
    cancellationPolicy: null,
    payments: [
      { id: "pay-1", amountPaise: 100_000, refunds: [], disputes: [] },
    ],
    occurrences: [
      {
        startsAt: hoursFromNow(-48),
        endsAt: hoursFromNow(-48 + 1),
        ordinal: 1,
        completionStatus: "COMPLETED",
      },
      {
        startsAt: hoursFromNow(72),
        endsAt: hoursFromNow(72 + 1),
        ordinal: 1,
        completionStatus: "SCHEDULED",
      },
      {
        startsAt: hoursFromNow(96),
        endsAt: hoursFromNow(96 + 1),
        ordinal: 1,
        completionStatus: "SCHEDULED",
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRecordSystemError.mockResolvedValue(undefined);
});

describe("bookingAppointmentFilter", () => {
  it("selects by id when the caller already holds the wrapper", () => {
    // #1554 — the id IS the booking; there is no sibling set to widen to.
    expect(
      bookingAppointmentFilter({
        appointmentId: WRAPPER,
        mentorshipId: "sub-1",
      }),
    ).toEqual({ id: WRAPPER });
  });

  it("selects the class's one wrapper by its parent link", () => {
    expect(bookingAppointmentFilter({ classId: "class-1" })).toEqual({
      classId: "class-1",
    });
  });

  it("resolves a lone id for trials and unlinked rows", () => {
    expect(bookingAppointmentFilter({ appointmentId: "appt-trial" })).toEqual({
      id: "appt-trial",
    });
  });

  it("refuses to select everything when nothing identifies the booking", () => {
    // An empty filter would have matched every appointment in the table.
    expect(() => bookingAppointmentFilter({})).toThrow(/no booking identifier/);
  });
});

describe("resolveBookingRefundContext", () => {
  it("finds the mentorship's payment on the wrapper", async () => {
    mockAppointmentFindFirst.mockResolvedValue(mentorshipRow());

    const ctx = await resolveBookingRefundContext({
      appointmentId: WRAPPER,
      mentorshipId: "sub-1",
    });

    expect(ctx.paidPayment).toEqual({
      id: "pay-1",
      amountPaise: 100_000,
      listPricePaise: expect.any(Number),
      refundablePaise: 100_000,
      goodwillPaise: 0,
      paidByMember: null,
    });
  });

  it("times the tier off the next UNDELIVERED session of the booking", async () => {
    mockAppointmentFindFirst.mockResolvedValue(mentorshipRow());

    const ctx = await resolveBookingRefundContext({
      mentorshipId: "sub-1",
    });

    // Session 1 is 48h in the past. Reading the earliest slot outright gave a
    // negative value and therefore a 0% tier on a plan with sessions still owed.
    expect(ctx.hoursUntilNextSession).toBeGreaterThan(71);
    expect(ctx.hoursUntilNextSession).toBeLessThan(73);
  });

  it("counts what has been delivered and what is still owed", async () => {
    mockAppointmentFindFirst.mockResolvedValue(mentorshipRow());

    const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    // The caller refuses to auto-refund a partly-consumed plan on this (#1006).
    expect(ctx.sessionsCompleted).toBe(1);
    expect(ctx.sessionsRemaining).toBe(2);
  });

  it("treats a RESCHEDULED slot as still owed, not as delivered", async () => {
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        { id: "pay-1", amountPaise: 100_000, refunds: [], disputes: [] },
      ],
      occurrences: [
        {
          startsAt: hoursFromNow(30),
          endsAt: hoursFromNow(30 + 1),
          ordinal: 1,
          completionStatus: "RESCHEDULED",
        },
      ],
    });

    const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    expect(ctx.sessionsRemaining).toBe(1);
    expect(ctx.sessionsCompleted).toBe(0);
    expect(ctx.hoursUntilNextSession).toBeGreaterThan(29);
  });

  it("quotes a released session that was never given a new time at full notice", async () => {
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        { id: "pay-1", amountPaise: 100_000, refunds: [], disputes: [] },
      ],
      occurrences: [
        {
          startsAt: hoursFromNow(-5),
          endsAt: hoursFromNow(-4),
          ordinal: 1,
          completionStatus: "RESCHEDULED",
        },
      ],
    });

    const ctx = await resolveBookingRefundContext({
      consultationId: "c-stranded",
    });

    // Not the lowest tier for a time that already passed.
    expect(ctx.hoursUntilNextSession).toBeGreaterThan(24 * 30);
  });

  it("applies the client's own late release before picking the shortest notice", async () => {
    // The client released session 1 with an hour's notice; session 2 is in 2 h.
    const releasedStart = hoursFromNow(-5);
    mockRescheduleFindMany.mockResolvedValueOnce([
      {
        id: "rr-1",
        status: "EXPIRED",
        createdAt: new Date(releasedStart.getTime() - HOUR),
        releasedSessions: [
          { ordinal: 1, startsAt: releasedStart.toISOString() },
        ],
      },
    ]);
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        { id: "pay-1", amountPaise: 100_000, refunds: [], disputes: [] },
      ],
      occurrences: [
        {
          startsAt: releasedStart,
          endsAt: hoursFromNow(-4),
          ordinal: 1,
          completionStatus: "RESCHEDULED",
        },
        {
          startsAt: hoursFromNow(2),
          endsAt: hoursFromNow(3),
          ordinal: 2,
          completionStatus: "SCHEDULED",
        },
      ],
    });

    const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    expect(ctx.hoursUntilNextSession).toBeCloseTo(1, 5);
  });

  it("never lets a never-replaced session outrank an imminent one", async () => {
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        { id: "pay-1", amountPaise: 100_000, refunds: [], disputes: [] },
      ],
      occurrences: [
        {
          startsAt: hoursFromNow(-5),
          endsAt: hoursFromNow(-4),
          ordinal: 1,
          completionStatus: "RESCHEDULED",
        },
        {
          startsAt: hoursFromNow(2),
          endsAt: hoursFromNow(3),
          ordinal: 2,
          completionStatus: "SCHEDULED",
        },
      ],
    });

    const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    expect(ctx.hoursUntilNextSession).toBeGreaterThan(1.9);
    expect(ctx.hoursUntilNextSession).toBeLessThan(2.1);
  });

  it("reports no live session for a paid but unallocated mentorship", async () => {
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        { id: "pay-1", amountPaise: 100_000, refunds: [], disputes: [] },
      ],
      occurrences: [],
    });

    const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    // null, not a negative number: "never scheduled" and "already started" are
    // different facts and only the caller can decide what each is worth.
    expect(ctx.hoursUntilNextSession).toBeNull();
    expect(ctx.paidPayment).not.toBeNull();
  });

  it("takes the terms stamped on the wrapper the buyer paid for", async () => {
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: policyRow("policy-paid", [
        { hoursBefore: 48, refundBps: 9_000 },
      ]),
      payments: [
        { id: "pay-1", amountPaise: 100_000, refunds: [], disputes: [] },
      ],
      occurrences: [],
    });

    const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    expect(ctx.policy.policyId).toBe("policy-paid");
    expect(ctx.policy.tiers).toEqual([{ hoursBefore: 48, refundPct: 90 }]);
  });

  it("reads a booking with no policy row at all as the platform ladder", async () => {
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        { id: "pay-1", amountPaise: 100_000, refunds: [], disputes: [] },
      ],
      occurrences: [],
    });

    const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    expect(ctx.policy).toEqual(PLATFORM_DEFAULT_TERMS);
  });

  it("scopes the payment lookup to one buyer for group events", async () => {
    mockAppointmentFindFirst.mockResolvedValue(null);

    await resolveBookingRefundContext({ classId: "class-1" }, "user-7");

    // Every attendee's Payment hangs off the same appointment, so an unscoped
    // lookup would refund whoever the DB returned first.
    expect(mockAppointmentFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          payments: expect.objectContaining({
            where: expect.objectContaining({ userId: "user-7" }),
          }),
        }),
      }),
    );
  });

  it("reads the shared occurrences unscoped by buyer (#1554)", async () => {
    mockAppointmentFindFirst.mockResolvedValue(null);

    await resolveBookingRefundContext({ classId: "class-1" }, "user-7");

    // Every attendee of a class shares the appointment's occurrences, so
    // there is no per-buyer subset to scope to; the buyer filter lives on the
    // payment lookup instead.
    expect(mockAppointmentFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          occurrences: expect.objectContaining({
            where: { deletedAt: null },
          }),
        }),
      }),
    );
  });

  it("leaves the slot lookup unscoped for a 1:1 booking", async () => {
    mockAppointmentFindFirst.mockResolvedValue(null);

    await resolveBookingRefundContext({ consultationId: "cons-1" });

    const where =
      mockAppointmentFindFirst.mock.calls[0][0].select.occurrences.where;
    expect(where).toEqual({ deletedAt: null });
  });

  it("escalates rather than silently refunding one of several payments", async () => {
    // Unreachable today — @@unique([userId, appointmentId]) allows one payment
    // per payer per appointment, and the CHARGE_MEMBER overage side-charge is
    // created with appointmentId: null precisely to avoid that clash. Which is
    // why it must be loud if it ever happens: the buyer would be refunded less
    // than they paid, and nothing else would say so.
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        { id: "pay-1", amountPaise: 100_000, refunds: [], disputes: [] },
        { id: "pay-2", amountPaise: 40_000, refunds: [], disputes: [] },
      ],
      occurrences: [],
    });

    const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    expect(ctx.paidPayment?.id).toBe("pay-1");
    expect(mockRecordSystemError).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "PAYMENT",
        context: expect.objectContaining({
          paymentIds: ["pay-1", "pay-2"],
        }),
      }),
    );
  });

  it("stays quiet for the ordinary single-payment booking", async () => {
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        { id: "pay-1", amountPaise: 100_000, refunds: [], disputes: [] },
      ],
      occurrences: [],
    });

    await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    expect(mockRecordSystemError).not.toHaveBeenCalled();
  });

  it("stays quiet for a class wrapper carrying one payment per attendee (#1554)", async () => {
    // Unscoped, a group wrapper legitimately holds N SUCCEEDED payments; the
    // alarm is about one PAYER being refunded less than they paid, so it only
    // has meaning once the lookup is scoped to a payer.
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        { id: "pay-a", amountPaise: 10_000, refunds: [], disputes: [] },
        { id: "pay-b", amountPaise: 10_000, refunds: [], disputes: [] },
      ],
      occurrences: [],
    });

    await resolveBookingRefundContext({ classId: "class-1" });
    expect(mockRecordSystemError).not.toHaveBeenCalled();

    await resolveBookingRefundContext({ classId: "class-1" }, "user-a");
    expect(mockRecordSystemError).toHaveBeenCalledTimes(1);
  });

  it("resolves a consultation exactly as before — one row, one payment", async () => {
    mockAppointmentFindFirst.mockResolvedValue({
      id: "appt-c1",
      cancellationPolicy: null,
      payments: [
        { id: "pay-c", amountPaise: 250_000, refunds: [], disputes: [] },
      ],
      occurrences: [
        {
          startsAt: hoursFromNow(5),
          endsAt: hoursFromNow(5 + 1),
          ordinal: 1,
          completionStatus: "SCHEDULED",
        },
      ],
    });

    const ctx = await resolveBookingRefundContext({
      appointmentId: "appt-c1",
      consultationId: "cons-1",
    });

    expect(ctx.paidPayment).toEqual({
      id: "pay-c",
      amountPaise: 250_000,
      listPricePaise: expect.any(Number),
      refundablePaise: 250_000,
      goodwillPaise: 0,
      paidByMember: null,
    });
    expect(ctx.sessionsCompleted).toBe(0);
    expect(ctx.hoursUntilNextSession).toBeGreaterThan(4);
  });

  it("nets prior refunds and lost chargebacks out of the refundable balance", async () => {
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        {
          id: "pay-1",
          amountPaise: 100_000,
          refunds: [
            { amountPaise: 20_000, status: "SUCCEEDED" },
            { amountPaise: 5_000, status: "PENDING" },
            // Moved no money, so it must not reduce the balance.
            { amountPaise: 40_000, status: "FAILED" },
          ],
          disputes: [
            { amountPaise: 10_000, status: "LOST" },
            // The bank already returned this one, so it reduces the balance
            // exactly as a LOST verdict does.
            { amountPaise: 5_000, status: "CHARGE_REFUNDED" },
            // Still contested — nothing has been pulled yet.
            { amountPaise: 30_000, status: "UNDER_REVIEW" },
          ],
        },
      ],
      occurrences: [],
    });

    const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    // Callers tier the gross but must clamp to this, or the refund operation
    // rejects the whole request instead of paying the remainder.
    expect(ctx.paidPayment?.amountPaise).toBe(100_000);
    expect(ctx.paidPayment?.refundablePaise).toBe(60_000);
  });

  it("never reports a negative refundable balance", async () => {
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        {
          id: "pay-1",
          amountPaise: 100_000,
          refunds: [{ amountPaise: 100_000, status: "SUCCEEDED" }],
          disputes: [{ amountPaise: 100_000, status: "LOST" }],
        },
      ],
      occurrences: [],
    });

    const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    expect(ctx.paidPayment?.refundablePaise).toBe(0);
  });

  it("distinguishes never-scheduled from all-slots-terminal", async () => {
    // These two look identical through sessionsCompleted/sessionsRemaining —
    // both zero — but only the first means the expert never held time.
    // Conflating them hands a full refund to anyone reading the booking after
    // a cancel has already terminalised its slots.
    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [{ id: "pay-1", amount: 100_000, refunds: [], disputes: [] }],
      occurrences: [],
    });
    expect(
      (await resolveBookingRefundContext({ mentorshipId: "s" })).slotsTotal,
    ).toBe(0);

    mockAppointmentFindFirst.mockResolvedValue({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [{ id: "pay-1", amount: 100_000, refunds: [], disputes: [] }],
      occurrences: [
        {
          startsAt: hoursFromNow(48),
          endsAt: hoursFromNow(48 + 1),
          ordinal: 1,
          completionStatus: "CANCELLED",
        },
      ],
    });
    const cancelled = await resolveBookingRefundContext({
      mentorshipId: "s",
    });
    expect(cancelled.slotsTotal).toBe(1);
    expect(cancelled.sessionsRemaining).toBe(0);
    expect(cancelled.sessionsCompleted).toBe(0);
  });

  describe("the voided sessions a cancel settles", () => {
    const voidedRow = (
      over: Record<string, unknown> = {},
      siblings: Record<string, unknown>[] = [],
      mentorship: unknown = null,
    ) => ({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [{ id: "pay-1", amount: 100_000, refunds: [], disputes: [] }],
      mentorship,
      occurrences: [
        {
          id: "occ-void",
          startsAt: hoursFromNow(-30),
          endsAt: hoursFromNow(-29),
          ordinal: 1,
          completionStatus: "VOIDED",
          isTentative: false,
          outcome: "CUT_SHORT",
          outcomeConfirmedAt: hoursFromNow(-1),
          seatsSettledAt: null,
          ...over,
        },
        ...siblings,
      ],
    });
    const makeUp = {
      id: "occ-make-up",
      startsAt: hoursFromNow(48),
      endsAt: hoursFromNow(49),
      ordinal: 1,
      completionStatus: "SCHEDULED",
      isTentative: false,
      outcome: null,
      outcomeConfirmedAt: null,
      seatsSettledAt: null,
    };

    it.each([
      ["a confirmed cut-short void", voidedRow(), ["occ-void"]],
      [
        "an outage void",
        voidedRow({ outcome: "PLATFORM_OUTAGE", outcomeConfirmedAt: null }),
        ["occ-void"],
      ],
      [
        "a negative verdict nobody confirmed",
        voidedRow({ outcomeConfirmedAt: null }),
        [],
      ],
      [
        "a void already settled",
        voidedRow({ seatsSettledAt: hoursFromNow(-2) }),
        [],
      ],
      ["a void with its make-up placed", voidedRow({}, [makeUp]), []],
      [
        "a plan's void, which settles with the plan",
        voidedRow({}, [], {
          sessionsTotal: 4,
          sessionsRefunded: 0,
          mentorshipPlan: { totalSessions: 4 },
        }),
        [],
      ],
    ])("%s", async (_label, row, expected) => {
      mockAppointmentFindFirst.mockResolvedValue(row);

      const ctx = await resolveBookingRefundContext({ appointmentId: WRAPPER });

      expect(ctx.unsettledVoidIds).toEqual(expected);
    });
  });

  /**
   * ₹36,000 for 24 sessions. Seven were held, session 8 ended an hour ago with
   * no verdict, and 16 are placed ahead, each more than a day away.
   */
  describe("a plan session that ended and waits for its verdict", () => {
    const session = (
      ordinal: number,
      startsInHours: number,
      over: Record<string, unknown> = {},
    ) => ({
      id: `occ-${ordinal}`,
      ordinal,
      startsAt: hoursFromNow(startsInHours),
      endsAt: hoursFromNow(startsInHours + 1),
      completionStatus: "COMPLETED",
      isTentative: false,
      outcome: null,
      outcomeConfirmedAt: null,
      seatsSettledAt: null,
      ...over,
    });
    const planRow = (eighth: Record<string, unknown>) => ({
      id: WRAPPER,
      cancellationPolicy: null,
      payments: [
        {
          id: "pay-1",
          amountPaise: 3_600_000,
          paymentIntent: "order_1",
          originalAmountPaise: 3_600_000,
          goodwillCoveredPaise: 0,
          refunds: [],
          disputes: [],
        },
      ],
      mentorship: {
        sessionsTotal: 24,
        sessionsRefunded: 0,
        mentorshipPlan: { totalSessions: 24 },
      },
      occurrences: [
        ...Array.from({ length: 7 }, (_, i) =>
          session(i + 1, -24 * (8 - i) - 2),
        ),
        session(8, -2, eighth),
        ...Array.from({ length: 16 }, (_, i) =>
          session(i + 9, 48 + 24 * i, { completionStatus: "SCHEDULED" }),
        ),
      ],
    });
    const quoteOf = async (
      eighth: Record<string, unknown>,
      isExpertInitiated: boolean,
    ) => {
      mockAppointmentFindFirst.mockResolvedValueOnce(planRow(eighth));
      const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });
      const { paidPayment, quotedAtMs: nowMs, ...inputs } = ctx;
      return {
        ctx,
        refundPaise: quoteBookingRefund({
          ...inputs,
          nowMs,
          isMentorship: true,
          isExpertInitiated,
          isFreeCreditFunded: false,
          grossPaise: paidPayment?.amountPaise ?? 0,
          refundablePaise: paidPayment?.refundablePaise ?? 0,
        }).refundPaise,
      };
    };

    it.each([true, false])(
      "is left out of the refund and named, whoever cancels (expert: %s): ₹24,000, never ₹25,500",
      async (isExpertInitiated) => {
        const { ctx, refundPaise } = await quoteOf(
          { completionStatus: "SCHEDULED" },
          isExpertInitiated,
        );

        expect(refundPaise).toBe(2_400_000);
        expect(ctx.awaitingVerdictIds).toEqual(["occ-8"]);
        expect(ctx.windowState).toBe("BEFORE");
      },
    );

    it("is left out as well while a verdict against someone waits for its confirmation", async () => {
      const { ctx, refundPaise } = await quoteOf(
        { completionStatus: "VOIDED", outcome: "HOST_ABSENT" },
        true,
      );

      expect(refundPaise).toBe(2_400_000);
      expect(ctx.awaitingVerdictIds).toEqual(["occ-8"]);
    });

    it("is named, and still counted once, while it is parked for a person", async () => {
      mockOccurrenceFindMany.mockResolvedValueOnce([{ id: "occ-8" }]);
      const { ctx, refundPaise } = await quoteOf(
        { completionStatus: "UNVERIFIED", outcome: "INCONCLUSIVE" },
        true,
      );

      expect(refundPaise).toBe(2_400_000);
      expect(ctx.sessionsCompleted).toBe(8);
      expect(ctx.awaitingVerdictIds).toEqual(["occ-8"]);
    });

    it("the expert's confirmed absence comes back in full, not at the lower top step of an organisation's ladder", async () => {
      mockAppointmentFindFirst.mockResolvedValueOnce({
        ...planRow({
          completionStatus: "VOIDED",
          outcome: "HOST_ABSENT",
          outcomeConfirmedAt: hoursFromNow(-0.5),
        }),
        cancellationPolicy: policyRow("org", [
          { hoursBefore: 0, refundBps: 5_000 },
        ]),
      });
      const ctx = await resolveBookingRefundContext({ mentorshipId: "sub-1" });
      const { paidPayment, quotedAtMs: nowMs, ...inputs } = ctx;
      const quote = quoteBookingRefund({
        ...inputs,
        nowMs,
        isMentorship: true,
        isExpertInitiated: false,
        isFreeCreditFunded: false,
        grossPaise: paidPayment?.amountPaise ?? 0,
        refundablePaise: paidPayment?.refundablePaise ?? 0,
      });

      // Half of the 16 ahead, and all of session 8, which is not called a problem on our side.
      expect(quote.refundPaise).toBe(1_200_000 + 150_000);
      expect(quote.outage).toEqual({ sessions: 0, paise: 0 });
    });

    it("is refunded with the rest once its void is confirmed", async () => {
      const { ctx, refundPaise } = await quoteOf(
        {
          completionStatus: "VOIDED",
          outcome: "HOST_ABSENT",
          outcomeConfirmedAt: hoursFromNow(-0.5),
        },
        true,
      );

      expect(refundPaise).toBe(2_550_000);
      expect(ctx.awaitingVerdictIds).toEqual([]);
    });
  });

  it("skips a soft-deleted wrapper", async () => {
    mockAppointmentFindFirst.mockResolvedValue(null);

    await resolveBookingRefundContext({ mentorshipId: "sub-1" });

    expect(mockAppointmentFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { mentorshipId: "sub-1", deletedAt: null },
      }),
    );
  });
});
