/**
 * A class, a webinar and a missed session under one expert with a co-host, for
 * the doors that move a sold session: locks, conflict reads and notices are
 * doubles, the rows are real and every published hour is read from them.
 */
import { expect, vi } from "vitest";
// The promise is read from real rows in the database tier.
vi.mock("../../lib/booking/class-promise", () => ({
  storeClassPromise: async () => undefined,
  promiseMovedSeries: async () => undefined,
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
const passThroughLocks = vi.hoisted(() => {
  const withLock = (_scope: unknown, run: () => unknown) => run();
  return { withEventCheckoutLock: withLock, withAppointmentLock: withLock };
});
vi.mock("../../utils/appointmentlock", async () => ({
  ...(
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).lockDoubles(),
  ...passThroughLocks,
  // The door reads its tiers at once, as the real one gives them.
  requestLockTiers: () => passThroughLocks,
}));
vi.mock("../../lib/booking/host-slot-batch", () => ({
  acceptedCohostProfileIds: async () => ["cohost-profile"],
  hostBatchEntries: () => [],
  lockHostBatchInTx: async () => undefined,
  lockPlanForMove: async () => undefined,
  withHostSlotBatch: (_entries: unknown, run: () => unknown) => run(),
}));
vi.mock("../../utils/scheduling-engine/ScheduleValidationService", () => ({
  ScheduleValidationService: vi.fn(function () {
    return {
      revalidateConflicts: async () => ({ isValid: true }),
    };
  }),
}));
vi.mock("../../lib/booking/retime-leave", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/retime-leave")>(
    "../../lib/booking/retime-leave",
  )),
  attendeeClashes: vi.fn(async () => []),
  extendRetimeLeave: vi.fn(async () => new Date()),
}));
vi.mock("../../lib/booking/allocation/event-data", () => ({
  followClassSessions: async () => undefined,
}));
vi.mock("../../lib/payments/payouts/earnings-hold", () => ({
  recomputeEarningsHold: async () => undefined,
  restoreEarningsHold: vi.fn(async () => 0),
}));
vi.mock("../../lib/collaborators/recipients", () => ({
  collaboratorUserIds: async () => [],
}));
vi.mock("../../lib/novu/service", () => ({
  notifyAppointmentRescheduled: vi.fn(async () => []),
  notifyAppointmentBooked: vi.fn(async () => []),
  notifyAppointmentCancelled: vi.fn(async () => []),
  notifyAppointmentCompleted: vi.fn(async () => []),
}));
vi.mock("../../lib/novu/stage-bell", () => ({
  stageBell: vi.fn(async () => undefined),
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(async () => undefined),
}));
vi.mock("../../lib/email/senders/booking", () => ({
  stageAppointmentRescheduledEmail: vi.fn(async () => []),
  stageAppointmentCancelledEmail: vi.fn(async () => []),
  stageAppointmentCompletedEmails: vi.fn(async () => []),
  stageClassDatesAddedEmails: vi.fn(async () => []),
}));

import prisma from "@/lib/prisma";
import type { HostedClass } from "@/lib/booking/class-sessions";
import { extendRetimeLeave } from "@/lib/booking/retime-leave";
import { stageAppointmentRescheduledEmail } from "@/lib/email/senders/booking";
import { notifyAppointmentRescheduled } from "@/lib/novu/service";
import { stageBell } from "@/lib/novu/stage-bell";
import { COHOST, eventAppointment, HOST } from "./draft-hold-world";
import { memTable, type Row } from "./mem-db";

export const HOUR = 3_600_000;
export const WEEK = 7 * 24 * HOUR;
/** 10:00 am on Wednesday 23 December 2026 in India, where the co-host publishes 10:00 to noon. */
export const OPEN = new Date("2026-12-23T04:30:00.000Z");
export const at = (hours: number) => new Date(OPEN.getTime() + hours * HOUR);
export const VIEWER = { zone: "Asia/Kolkata", own: true };

export type Hours = "weekly" | "custom";

/** A learner who paid ₹4,000 by card on 1 December; `edit` changes the seat or its order. */
export const paidSeat = (
  userId: string,
  edit: { seat?: Row; payment?: Row } = {},
): { seat: Row; payment: Row } => {
  const createdAt = new Date("2026-12-01T00:00:00.000Z");
  return {
    seat: {
      id: `seat-${userId}`,
      appointmentId: "class",
      userId,
      role: "LEARNER",
      status: "CONFIRMED",
      createdAt,
      holdStartedAt: null,
      paymentId: `pay-${userId}`,
      sessionsSold: [1, 2, 3, 4],
      ...edit.seat,
    },
    payment: {
      id: `pay-${userId}`,
      appointmentId: "class",
      userId,
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
      createdAt,
      paymentIntent: "pay_card",
      amountPaise: 400_000,
      originalAmountPaise: 400_000,
      refundOwedKey: null,
      refundOwedPaise: null,
      refunds: [],
      disputes: [],
      ...edit.payment,
    },
  };
};

export function buildWorld(
  hours: Hours,
  sessions = 1,
  seats: ReturnType<typeof paidSeat>[] = [paidSeat("learner")],
  /** Changes the webinar's one session. */
  webinarSession: Row = {},
) {
  const old = (i: number) => new Date(OPEN.getTime() + i * WEEK + 8 * HOUR);
  const eventOf = (kind: "class" | "webinar", rows: Row[]) =>
    eventAppointment({
      id: kind,
      kind,
      status: "SCHEDULED",
      cohostProfileIds: [COHOST.profileId],
      sessions: rows,
    });
  const live = Array.from({ length: sessions }, (_, i) => ({
    ordinal: i + 1,
    startsAt: old(i),
    endsAt: new Date(old(i).getTime() + HOUR),
  }));
  const missed = {
    id: "missed",
    ordinal: 90,
    startsAt: new Date("2026-12-22T04:30:00.000Z"),
    endsAt: new Date("2026-12-22T05:30:00.000Z"),
    completionStatus: "CANCELLED",
    hostCancelledAt: new Date("2026-12-20T04:30:00.000Z"),
    voidedAt: null,
    outcome: null,
    outcomeConfirmedAt: null,
    seatsSettledAt: null,
  };
  const occurrences = memTable(
    [
      eventOf("class", [...live, missed]),
      eventOf("webinar", [{ ...live[0], ...webinarSession }]),
    ].flatMap((appointment) => appointment.occurrences as Row[]),
  );
  // The column's default, which the database fills.
  const insert = occurrences.create.getMockImplementation()!;
  occurrences.create.mockImplementation(({ data }) =>
    insert({ data: { completionStatus: "SCHEDULED", ...data } }),
  );
  const team = (planKey: string) => ({
    [planKey]: "plan",
    status: "ACCEPTED",
    expertProfileId: COHOST.profileId,
    expertProfile: {
      deletedAt: null,
      user: { id: COHOST.userId, name: "Arjun Mehta" },
    },
  });
  const coverage = {
    expertProfile: memTable([
      {
        id: COHOST.profileId,
        deletedAt: null,
        scheduleType: hours.toUpperCase(),
      },
      {
        id: HOST.profileId,
        userId: HOST.userId,
        user: { name: "Hannah" },
        deletedAt: null,
        scheduleType: "WEEKLY",
      },
    ]),
    availabilityWindowWeekly: memTable([
      {
        id: "weekly",
        expertProfileId: COHOST.profileId,
        timezone: "Asia/Kolkata",
        localStartDay: "WEDNESDAY",
        localEndDay: "WEDNESDAY",
        localStartMinutes: 600,
        localEndMinutes: 720,
      },
      {
        id: "host-weekly",
        expertProfileId: HOST.profileId,
        timezone: "Asia/Kolkata",
        localStartDay: "WEDNESDAY",
        localEndDay: "WEDNESDAY",
        localStartMinutes: 540,
        localEndMinutes: 690,
      },
    ]),
    availabilityWindowCustom: memTable(
      Array.from({ length: Math.max(1, sessions) }, (_, i) => ({
        expertProfileId: COHOST.profileId,
        startsAt: new Date(OPEN.getTime() + i * WEEK),
        endsAt: new Date(OPEN.getTime() + i * WEEK + 2 * HOUR),
      })),
    ),
  };
  const client = {
    class: {
      findUnique: async () => ({
        status: "SCHEDULED",
        schedulingTimezone: "Asia/Kolkata",
      }),
      findUniqueOrThrow: async () => ({ retimeDeadlineAt: OPEN }),
    },
    appointment: {
      findUnique: async () => ({
        organizationId: null,
        class: { classPlan: { totalSessions: sessions } },
        webinar: {
          id: "webinar-event",
          status: "SCHEDULED",
          webinarPlan: plan,
        },
        occurrences: occurrences.rows.filter(
          (row) =>
            row.appointmentId === "webinar" &&
            row.completionStatus === "SCHEDULED",
        ),
      }),
    },
    appointmentOccurrence: occurrences,
    user: { findMany: async () => [] },
    appointmentParticipant: memTable(seats.map(({ seat }) => seat)),
    windowBackupInterest: memTable([]),
    payment: memTable(seats.map(({ payment }) => payment)),
    bookingStatusHistory: memTable([]),
    // The payment row lock a credit seat's item takes.
    $queryRaw: async () => [],
    systemEvent: memTable([]),
    referralCreditUsage: {
      ...memTable([]),
      aggregate: async () => ({ _sum: { amountPaise: null } }),
    },
    refund: memTable([]),
    dispute: memTable([]),
  };
  const tx = {
    ...client,
    ...coverage,
    collaborator: memTable([team("classPlanId"), team("webinarPlanId")]),
  };
  // Published hours are readable inside the transaction only.
  const beforeWrite = vi.fn();
  Object.assign(prisma, client, {
    $transaction: async (run: (t: unknown) => unknown) => {
      beforeWrite();
      return run(tx);
    },
  });
  const before = structuredClone(
    occurrences.rows.map(({ id, startsAt, movedAt }) => [
      id,
      startsAt,
      movedAt,
    ]),
  );
  return {
    tx,
    coverage,
    occurrences,
    beforeWrite,
    expectNothingWritten: () => {
      expect(
        occurrences.rows.map((row) => [row.id, row.startsAt, row.movedAt]),
      ).toEqual(before);
      expect(tx.bookingStatusHistory.create).not.toHaveBeenCalled();
      for (const staged of [
        extendRetimeLeave,
        notifyAppointmentRescheduled,
        stageBell,
        stageAppointmentRescheduledEmail,
      ]) {
        expect(staged).not.toHaveBeenCalled();
      }
    },
  };
}

const plan = {
  id: "plan",
  title: "Spanish B1",
  expertProfileId: HOST.profileId,
  expertProfile: { user: { id: HOST.userId, name: "Hannah" } },
};
export const hosted = {
  found: true,
  appointment: { id: "class", organizationId: null },
  cls: { id: "class-event", classPlan: plan },
} as unknown as HostedClass;
