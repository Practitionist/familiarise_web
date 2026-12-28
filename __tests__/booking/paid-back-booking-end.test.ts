// @vitest-environment node
/** A 1:1 booking, a mentorship or a trial ends once all the money paid for it went back, and only then. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockWaiters = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("../../lib/booking/backup-interest", () => ({
  stageNoticesForFreedWindows: mockWaiters,
}));
const mockBell = vi.hoisted(() => vi.fn(async () => []));
vi.mock("../../lib/novu/service", () => ({
  notifyAppointmentCancelled: mockBell,
}));
const mockEmail = vi.hoisted(() => vi.fn(async () => []));
vi.mock("../../lib/email/senders/booking", () => ({
  stageAppointmentCancelledEmail: mockEmail,
}));

const mockCover = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => undefined),
);
vi.mock("../../lib/payments/operations/goodwill-cost", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/operations/goodwill-cost")
  >("../../lib/payments/operations/goodwill-cost")),
  coverWithGoodwill: mockCover,
}));

import { refundNote } from "../../lib/payments/operations/refund-cause";
import { endPaidBackBooking } from "../../lib/booking/paid-back-booking-end";

const HOUR = 3_600_000;
const NOW = new Date("2026-12-28T10:00:00Z");
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);

type Session = { id: string; startsAt: Date; completionStatus: string };
const session = (
  id: string,
  hours: number,
  completionStatus = "SCHEDULED",
) => ({
  id,
  startsAt: at(hours),
  endsAt: at(hours + 1),
  completionStatus,
  expertProfileId: "host",
});
const paid = (over: object = {}) => ({
  id: "pay-1",
  amountPaise: 50_000,
  paymentIntent: "order_1",
  disputes: [] as object[],
  refunds: [{ amountPaise: 50_000, metadata: { source: "app" } }] as object[],
  ...over,
});

/** The booking as the ending reads it, and a transaction that records what it wrote. */
function world(shape: {
  kind?: "consultation" | "mentorship" | "trial";
  /** The status another door may have written since the read. */
  status?: string;
  sessions?: Session[];
  payments?: object[];
  openProposals?: string[];
}) {
  const { kind = "consultation", status = "APPROVED" } = shape;
  const sessions = shape.sessions ?? [session("s-1", 24)];
  const plan = {
    title: "Career talk",
    totalSessions: 4,
    expertProfile: { user: { id: "expert", name: "Hannah" } },
  };
  const request = {
    id: "request",
    status,
    sessionsTotal: 4,
    requestedBy: { user: { name: "Asha" } },
    consultationPlan: plan,
    mentorshipPlan: plan,
    learnerProfile: { user: { name: "Asha" } },
  };
  const parent = {
    findUnique: async () => ({ status: request.status, appointment: null }),
    updateMany: async ({
      where,
      data,
    }: {
      where: { status: { in: string[] } };
      data: object;
    }) => {
      if (!where.status.in.includes(request.status)) return { count: 0 };
      Object.assign(request, data);
      return { count: 1 };
    },
  };
  const proposals = (shape.openProposals ?? []).map((id) => ({
    id,
    status: "PENDING",
  }));
  const tx = {
    appointment: {
      findUnique: async () => ({
        organizationId: null,
        consultation: kind === "consultation" ? request : null,
        mentorship: kind === "mentorship" ? request : null,
        trial: kind === "trial" ? request : null,
        payments: shape.payments ?? [paid()],
        occurrences: sessions,
        rescheduleRequests: proposals,
      }),
      updateMany: async () => ({ count: 1 }),
    },
    appointmentParticipant: {
      findMany: async () => [],
      updateMany: async () => ({ count: 0 }),
    },
    consultation: parent,
    mentorship: parent,
    trial: parent,
    rescheduleRequest: {
      findMany: async () => proposals,
      findUnique: async () => proposals[0],
      updateMany: async ({ data }: { data: object }) => {
        for (const p of proposals) Object.assign(p, data);
        return { count: proposals.length };
      },
    },
    appointmentOccurrence: {
      findMany: async () => [],
      updateManyAndReturn: async ({
        where,
        data,
      }: {
        where: { id?: { in: string[] } };
        data: object;
      }) => {
        const moved = sessions.filter((s) => where.id?.in.includes(s.id));
        for (const s of moved) Object.assign(s, data);
        return moved;
      },
    },
    bookingStatusHistory: { create: vi.fn(async () => ({})) },
    expertEarnings: {
      findMany: async () => [],
      findFirst: async () => null,
      aggregate: async () => ({ _sum: {}, _count: {} }),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    organizationEarnings: { updateMany: vi.fn(async () => ({ count: 0 })) },
  };
  const end = () =>
    endPaidBackBooking(tx as never, "appt", { at: NOW, actorUserId: "ops" });
  return { end, request, sessions, proposals };
}

beforeEach(() => vi.clearAllMocks());

const untouched = async (w: ReturnType<typeof world>) => {
  const before = structuredClone([w.request, w.sessions]);
  await expect(w.end()).resolves.toBe(false);
  expect([w.request, w.sessions]).toEqual(before);
  expect(mockWaiters).not.toHaveBeenCalled();
  expect(mockBell).not.toHaveBeenCalled();
  expect(mockEmail).not.toHaveBeenCalled();
};

describe("a booking whose whole price went back", () => {
  it("is cancelled, its time freed for whoever waits, and the expert told", async () => {
    const w = world({});
    await w.end();

    expect(w.request).toMatchObject({
      status: "CANCELLED",
      cancelledAt: NOW,
      cancelledById: null,
    });
    expect(w.sessions[0]).toMatchObject({
      completionStatus: "CANCELLED",
      deletedAt: NOW,
    });
    expect(mockWaiters).toHaveBeenCalledWith(expect.anything(), "host", [
      expect.objectContaining({ id: "s-1" }),
    ]);
    expect(mockBell).toHaveBeenCalledWith(
      ["expert"],
      expect.objectContaining({ cancelledBy: "system", learnerName: "Asha" }),
      expect.objectContaining({ dedupeKey: "paid-back:appt" }),
    );
    expect(mockEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userIds: ["expert"], startsAt: at(24) }),
    );
  });

  it("keeps a mentorship's sessions that have started and releases the rest", async () => {
    const w = world({
      kind: "mentorship",
      sessions: [
        session("done", -48, "COMPLETED"),
        session("now", -0.5),
        session("moved", 12, "RESCHEDULED"),
        session("next", 24),
      ],
    });
    await w.end();

    expect(w.request.status).toBe("CANCELLED");
    expect(w.sessions.map((s) => s.completionStatus)).toEqual([
      "COMPLETED",
      "SCHEDULED",
      "CANCELLED",
      "CANCELLED",
    ]);
    // The moved session gave its time up earlier, so only the placed one frees time now.
    expect(mockWaiters).toHaveBeenCalledWith(expect.anything(), "host", [
      expect.objectContaining({ id: "next" }),
    ]);
  });

  it("cancels a trial through its own machine and answers that the booking is over", async () => {
    const w = world({ kind: "trial", status: "SCHEDULED" });
    await expect(w.end()).resolves.toBe(true);
    expect(w.request.status).toBe("CANCELLED");
    expect(w.sessions[0].completionStatus).toBe("CANCELLED");
    expect(mockBell).toHaveBeenCalledWith(
      ["expert"],
      expect.objectContaining({ appointmentType: "TRIAL" }),
      expect.anything(),
    );
  });

  it("ends a mentorship with nothing placed yet", async () => {
    const w = world({ kind: "mentorship", sessions: [] });
    await w.end();
    expect(w.request.status).toBe("CANCELLED");
    expect(mockWaiters).not.toHaveBeenCalled();
    expect(mockBell).toHaveBeenCalledTimes(1);
  });

  it("ends one that waits on a move of the whole booking, and closes the proposal", async () => {
    const w = world({
      status: "PENDING",
      sessions: [session("s-1", 24, "RESCHEDULED")],
      openProposals: ["move-1"],
    });
    await w.end();
    expect(w.request.status).toBe("CANCELLED");
    expect(w.proposals[0].status).toBe("DECLINED");
  });

  it("after goodwill takes back the shares of the sessions never held, a voided one among them", async () => {
    const goodwill = paid({
      goodwillCoveredPaise: 0,
      refunds: [
        {
          amountPaise: 50_000,
          metadata: null,
          status: "SUCCEEDED",
          purpose: "GOODWILL",
        },
      ],
    });
    const w = world({
      kind: "mentorship",
      sessions: [
        session("held", -48, "COMPLETED"),
        session("void", -24, "VOIDED"),
        session("next", 24),
      ],
      payments: [goodwill],
    });
    await expect(w.end()).resolves.toBe(true);
    // Four sessions sold, one held: three quarters of the price.
    expect(mockCover).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        paymentId: "pay-1",
        owedPaise: 37_500,
        sendsPaise: 0,
        goodwillPaise: 50_000,
      }),
    );
  });

  it("counts what the bank took through a dispute as money that went back", async () => {
    const w = world({
      payments: [
        paid({
          refunds: [{ amountPaise: 20_000, metadata: {} }],
          disputes: [
            {
              status: "LOST",
              amountPaise: 30_000,
              deductedAmountPaise: 30_000,
            },
          ],
        }),
      ],
    });
    await w.end();
    expect(w.request.status).toBe("CANCELLED");
  });

  it("ends one paid with credit once all the credit is back", async () => {
    const credit = (source: string) =>
      paid({
        amountPaise: 0,
        paymentIntent: "free_1",
        refunds: [{ amountPaise: 0, metadata: { source } }],
      });
    await untouched(world({ payments: [credit("free-credit-partial")] }));
    const w = world({ payments: [credit("free-credit")] });
    await w.end();
    expect(w.request.status).toBe("CANCELLED");
  });
});

describe("the refund notice", () => {
  it("says the booking is over, after what the money is for", () => {
    expect(refundNote("ops refund: asked", 50_000)).toBeUndefined();
    expect(refundNote("ops refund: asked", 50_000, true)).toBe(
      "This booking is now over, and none of its remaining sessions will take place.",
    );
  });
});

describe("stays as it is", () => {
  it("while another payment for it stands", () =>
    untouched(
      world({
        kind: "mentorship",
        payments: [paid(), paid({ id: "pay-2", refunds: [] })],
      }),
    ));

  it("while part of the price is still with us", () =>
    untouched(
      world({
        payments: [paid({ refunds: [{ amountPaise: 49_999, metadata: {} }] })],
      }),
    ));

  it("when its only session has already started", () =>
    untouched(world({ sessions: [session("s-1", -0.5)] })));

  it("when every session of the plan was used", () =>
    untouched(
      world({
        kind: "mentorship",
        sessions: [1, 2, 3, 4].map((n) =>
          session(`s-${n}`, -24 * n, "COMPLETED"),
        ),
      }),
    ));

  it.each(["CANCELLED", "REJECTED", "EXPIRED", "COMPLETED", "PENDING"])(
    "when it is already %s",
    (status) => untouched(world({ status })),
  );
});
