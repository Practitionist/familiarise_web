/**
 * @vitest-environment node
 */

/**
 * The buyer's trial pick, written in one transaction: a free trial confirms
 * at once (a confirmed session, CONFIRMED seats, SCHEDULED through the CAS);
 * a paid trial holds the time (a tentative session, HELD seats,
 * AWAITING_PAYMENT with the pay window closing 15 minutes before the start).
 * A refused time writes nothing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const refusal = vi.hoisted(() => ({
  value: null as null | "OUTSIDE_AVAILABILITY" | "SLOT_TAKEN",
}));
vi.mock("../../lib/trials/slot-check", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/trials/slot-check")
  >("../../lib/trials/slot-check");
  return {
    ...actual,
    trialWindowRefusal: vi.fn(async () => refusal.value),
  };
});
const recordParticipants = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../lib/booking/participants", () => ({
  recordParticipants: (...a: unknown[]) => recordParticipants(...(a as [])),
}));

import { payWindowEnd } from "../../lib/payments/operations/approval-payment";
import {
  bookTrialInTx,
  FreeTrialLimitError,
  TrialDailyLimitError,
  TrialTimeRefusedError,
} from "../../lib/trials/book-trial";
import type { Tx } from "../../lib/prisma";

const NOW = new Date("2026-11-10T08:00:00.000Z");
const START = new Date("2026-11-12T10:00:00.000Z");
const END = new Date("2026-11-12T10:30:00.000Z");

/** `requestedToday`: when the learner's earlier trials were requested. */
function fakeTx(requestedToday: Date[] = []) {
  const requested = [...requestedToday];
  const tx = {
    appointment: {
      create: vi.fn(async function () {
        return { id: "apt-1" };
      }),
    },
    trial: {
      // The pair holds no blocking trial.
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(
        async ({
          where,
          take,
        }: {
          where: { requestedAt: { gt: Date } };
          take?: number;
        }) =>
          requested
            .filter((at) => at > where.requestedAt.gt)
            .sort((a, b) => b.getTime() - a.getTime())
            .slice(0, take)
            .map((requestedAt, i) => ({
              id: `t${i}`,
              status: "SCHEDULED",
              requestedAt,
            })),
      ),
      create: vi.fn(async ({ data }: { data: { status: string } }) => {
        requested.push(NOW);
        return { id: "trial-1", status: data.status, appointmentId: "apt-1" };
      }),
      updateMany: vi.fn(),
    },
    payment: { findMany: vi.fn(async () => []) },
    bookingStatusHistory: {
      create: vi.fn(async function () {
        return {};
      }),
    },
  };
  return { tx };
}

const createdData = (tx: ReturnType<typeof fakeTx>["tx"]) =>
  (tx.trial.create.mock.calls[0] as unknown as [{ data: object }])[0].data;

const args = (paid: boolean) => ({
  learnerProfileId: "cee-1",
  expertProfileId: "cp-1",
  mentorshipPlanId: "plan-1",
  notes: null,
  organizationId: null,
  learnerUserId: "u-buyer",
  expertUserId: "u-expert",
  paid,
  agreedPricePaise: paid ? 49_900 : 0,
  startsAt: START,
  endsAt: END,
  now: NOW,
});

beforeEach(() => {
  vi.clearAllMocks();
  refusal.value = null;
});

it("a free pick writes a confirmed session and moves the trial straight to SCHEDULED", async () => {
  const { tx } = fakeTx();
  const out = await bookTrialInTx(tx as unknown as Tx, args(false));

  expect(tx.appointment.create).toHaveBeenCalledWith({
    data: {
      appointmentType: "TRIAL",
      occurrences: {
        create: expect.objectContaining({
          ordinal: 1,
          startsAt: START,
          endsAt: END,
          isTentative: false,
          expertProfileId: "cp-1",
        }),
      },
    },
    select: { id: true },
  });
  expect(recordParticipants).toHaveBeenCalledWith(
    tx,
    "apt-1",
    expect.any(Array),
    expect.objectContaining({ status: "CONFIRMED" }),
  );
  // Born in its final state: no PENDING row and no transition.
  expect(createdData(tx)).toMatchObject({ status: "SCHEDULED" });
  expect(createdData(tx)).not.toHaveProperty("paymentDueAt");
  expect(tx.trial.updateMany).not.toHaveBeenCalled();
  expect(out).toEqual(
    expect.objectContaining({ status: "SCHEDULED", appointmentId: "apt-1" }),
  );
  // One creation row, in this transaction.
  expect(tx.bookingStatusHistory.create).toHaveBeenCalledTimes(1);
  expect(tx.bookingStatusHistory.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      fromStatus: "CREATED",
      toStatus: "SCHEDULED",
    }),
  });
});

it("a paid pick holds the time tentatively, AWAITING_PAYMENT, with the pay window pinned to the start", async () => {
  const { tx } = fakeTx();
  await bookTrialInTx(tx as unknown as Tx, args(true));

  expect(tx.appointment.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        occurrences: {
          create: expect.objectContaining({ isTentative: true }),
        },
      }),
    }),
  );
  expect(recordParticipants).toHaveBeenCalledWith(
    tx,
    "apt-1",
    expect.any(Array),
    expect.objectContaining({ status: "HELD" }),
  );
  const dueAt = payWindowEnd(NOW, START);
  // 24 h from now ends before the session, so the window is the full 24 h.
  expect(dueAt.toISOString()).toBe("2026-11-11T08:00:00.000Z");
  expect(createdData(tx)).toMatchObject({
    status: "AWAITING_PAYMENT",
    paymentDueAt: dueAt,
  });
});

it("a pick close to the start closes the pay window 15 minutes before it", () => {
  const soon = new Date(NOW.getTime() + 3 * 3_600_000);
  expect(payWindowEnd(NOW, soon).toISOString()).toBe(
    new Date(soon.getTime() - 15 * 60_000).toISOString(),
  );
});

it.each(["OUTSIDE_AVAILABILITY", "SLOT_TAKEN"] as const)(
  "a %s time throws the typed refusal and writes nothing",
  async (code) => {
    refusal.value = code;
    const { tx } = fakeTx();
    const err = await bookTrialInTx(tx as unknown as Tx, args(false)).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TrialTimeRefusedError);
    expect((err as TrialTimeRefusedError).code).toBe(code);
    expect((err as TrialTimeRefusedError).httpStatus).toBe(
      code === "SLOT_TAKEN" ? 409 : 400,
    );
    expect(tx.appointment.create).not.toHaveBeenCalled();
    expect(tx.trial.create).not.toHaveBeenCalled();
  },
);

it("refuses a free trial past the month's three before anything is written, and never a paid one", async () => {
  const days = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
  const used = [days(20), days(9), days(2)];
  const free = fakeTx(used).tx;
  await expect(
    bookTrialInTx(free as unknown as Tx, args(false)),
  ).rejects.toEqual(new FreeTrialLimitError(days(-10)));
  expect(free.trial.create).not.toHaveBeenCalled();

  const paid = fakeTx(used).tx;
  await bookTrialInTx(paid as unknown as Tx, args(true));
  expect(paid.trial.create).toHaveBeenCalledTimes(1);
});

describe("three trials in any 24 hours, counted where the trial is written", () => {
  const hoursAgo = (hours: number) =>
    new Date(NOW.getTime() - hours * 3_600_000);

  it("two requests with one left, one after the other under the learner's lock: one trial, one refusal", async () => {
    const { tx } = fakeTx([hoursAgo(20), hoursAgo(2)]);
    await bookTrialInTx(tx as unknown as Tx, args(true));
    const second = await bookTrialInTx(tx as unknown as Tx, args(true)).catch(
      (e: unknown) => e,
    );

    expect(tx.trial.create).toHaveBeenCalledTimes(1);
    expect(tx.appointment.create).toHaveBeenCalledTimes(1);
    expect(second).toBeInstanceOf(TrialDailyLimitError);
    expect((second as TrialDailyLimitError).message).toBe(
      "You've reached today's trial request limit.",
    );
    // The place frees when the oldest of the three leaves the 24 hours.
    expect((second as TrialDailyLimitError).retryAt).toEqual(
      new Date(hoursAgo(20).getTime() + 24 * 3_600_000),
    );
  });

  it("a trial requested more than 24 hours ago no longer counts", async () => {
    const { tx } = fakeTx([hoursAgo(30), hoursAgo(25), hoursAgo(3)]);
    await bookTrialInTx(tx as unknown as Tx, args(true));
    expect(tx.trial.create).toHaveBeenCalledTimes(1);
  });

  it("counts the learner's trials with every expert, whatever became of them", async () => {
    const { tx } = fakeTx();
    await bookTrialInTx(tx as unknown as Tx, args(true));
    expect(tx.trial.findMany).toHaveBeenCalledWith({
      where: {
        learnerProfileId: "cee-1",
        requestedAt: { gt: hoursAgo(24) },
      },
      orderBy: { requestedAt: "desc" },
      take: 3,
      select: { requestedAt: true },
    });
  });
});
