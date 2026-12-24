/**
 * A free extra session on a sold class, inserted by hand: the database takes only a well-formed one, and with one
 * held and one still ahead the class refunds, ends and is counted exactly as without them.
 * The seat: ₹8,000 for eight ₹1,000 sessions, two delivered.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import prisma from "../../../lib/prisma";
import { futureAt } from "./harness";
import { hostCancels } from "./harness-class-series.vt";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";
import {
  classEndsAfter,
  EIGHT_SESSIONS_TWO_HELD,
  paidClassSeat,
} from "./harness-release-doors.vt";
import { daysAgo, UNIT } from "./harness-sold-seats.vt";

vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).cronLockPassThroughMock(),
);
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);

import { seatLedger } from "../../../lib/booking/class-series";
import { hostedBookingsForUser } from "../../../lib/compliance/erasure/scrub-user";
import { SOLD_SESSIONS_HELD_WHERE } from "../../../lib/booking/extra-sessions";

refundOnRowsEachTest();

const HOUR_MS = 3_600_000;

/** The class with Extra 1 held yesterday and Extra 2 a month ahead, the learner copied into both. */
async function classWithExtras() {
  const world = await paidClassSeat(EIGHT_SESSIONS_TWO_HELD);
  const add = (
    ordinal: number,
    startsAt: Date,
    completionStatus: "COMPLETED" | "SCHEDULED",
  ) =>
    prisma.appointment.create({
      data: {
        appointmentType: "EXTRA_SESSION",
        extraOfAppointmentId: world.cls.appointmentId,
        occurrences: {
          create: {
            ordinal,
            startsAt,
            endsAt: new Date(startsAt.getTime() + HOUR_MS / 2),
            isTentative: false,
            completionStatus,
            expertProfileId: world.host.expertProfileId,
          },
        },
        participants: {
          create: {
            userId: world.seat.userId,
            role: "LEARNER",
            status: "CONFIRMED",
          },
        },
      },
      include: { occurrences: true },
    });
  const held = await add(1, daysAgo(1.5), "COMPLETED");
  const ahead = await add(2, futureAt(30, 3), "SCHEDULED");
  return { ...world, held, ahead };
}

describe("what the database takes", () => {
  it.each([
    ["an extra with no parent", { extraOfAppointmentId: null }],
    ["a parent on another kind", { appointmentType: "TRIAL" as const }],
  ])("refuses %s", async (_label, edit) => {
    const { cls } = await paidClassSeat(EIGHT_SESSIONS_TWO_HELD);
    await expect(
      prisma.appointment.create({
        data: {
          appointmentType: "EXTRA_SESSION",
          extraOfAppointmentId: cls.appointmentId,
          ...edit,
        },
      }),
    ).rejects.toThrow(/appointment_parent_matches_type/);
  });

  it("refuses to make a class's own booking an extra, and to delete a booking that has extras", async () => {
    const { cls } = await classWithExtras();
    await expect(
      prisma.appointment.update({
        where: { id: cls.appointmentId },
        data: { appointmentType: "EXTRA_SESSION" },
      }),
    ).rejects.toThrow(/appointment_parent_matches_type/);
    await expect(
      prisma.appointment.delete({ where: { id: cls.appointmentId } }),
    ).rejects.toThrow();
  });

  it("refuses an extra over a confirmed session of the same expert", async () => {
    const { ahead } = await classWithExtras();
    const [session] = ahead.occurrences;
    await expect(
      prisma.appointment.create({
        data: {
          appointmentType: "EXTRA_SESSION",
          extraOfAppointmentId: ahead.extraOfAppointmentId,
          occurrences: {
            create: {
              ordinal: 3,
              startsAt: session.startsAt,
              endsAt: session.endsAt,
              isTentative: false,
              expertProfileId: session.expertProfileId,
            },
          },
        },
      }),
    ).rejects.toThrow(/occurrence_no_confirmed_overlap/);
  });
});

it("the seat still holds eight sessions, two delivered, at ₹1,000 each", async () => {
  const { cls, seat } = await classWithExtras();
  const ledger = await seatLedger(
    prisma,
    {
      appointmentId: cls.appointmentId,
      createdAt: daysAgo(30),
      sessionsSold: [1, 2, 3, 4, 5, 6, 7, 8],
    },
    8 * UNIT,
  );
  expect(ledger).toMatchObject({ heldCount: 8, deliveredHeld: 2 });
  expect(Number(ledger.unitPaise)).toBe(UNIT);
  expect(await refundedPaise(seat.paymentId)).toBe(0);
});

it("cancelling the class refunds the six sessions left, ₹6,000", async () => {
  const { host, cls, seat } = await classWithExtras();
  expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);
  expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
});

it("the class ends with its last sold session, though an extra is still ahead, and refunds nothing", async () => {
  const { cls, seat, ahead } = await classWithExtras();
  await classEndsAfter(cls, 6, seat.paymentId);
  expect(await refundedPaise(seat.paymentId)).toBe(0);
  expect(
    await prisma.appointmentOccurrence.count({
      where: { appointmentId: ahead.id, completionStatus: "SCHEDULED" },
    }),
  ).toBe(1);
});

it("an expert with an extra session still to run can't be erased yet", async () => {
  const { host } = await classWithExtras();
  expect(await hostedBookingsForUser(prisma, host.userId)).toMatchObject({
    hasActive: true,
    breakdown: { extraSessions: 1 },
  });
});

it("a held extra is not one of the sessions held", async () => {
  const { held } = await classWithExtras();
  expect(
    await prisma.appointmentOccurrence.count({
      where: { AND: [SOLD_SESSIONS_HELD_WHERE, { appointmentId: held.id }] },
    }),
  ).toBe(0);
});
