/**
 * An operator's ₹1,000 hand refund through the issue door, interleaved on two
 * connections with a door that releases an ₹8,000 class seat of eight ₹1,000
 * sessions, two delivered: whichever commits first, the other sees it, and the
 * buyer gets ₹6,000 in all (₹4,000 at class end, which owes only the four
 * sessions never scheduled). The door's own refund drive fails once, so its
 * owed refund is still stamped when the hand refund lands.
 */
import { describe, expect, it } from "vitest";
import "./harness-guard-mocks.vt";
import prisma from "../../../lib/prisma";
import { banLearner } from "./harness-ban";
import { hostCancels } from "./harness-class-series.vt";
import { holdNextSessions } from "./harness-release-doors.vt";
import {
  classSeat,
  failNextDrive,
  issue,
  realWriterEachTest,
  refundsOf,
  sweepNow,
  UNDELIVERED,
  UNIT,
} from "./harness-guard-races.vt";
import { gateHolder } from "./harness-gates.vt";
import { removeAttendeeForConduct } from "../../../lib/booking/conduct-removal";
import { sweepConductRemovalDeadlines } from "../../../lib/support/conduct-removal-case";
import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import { HOUR_MS } from "./harness";

await realWriterEachTest();

type Seat = Awaited<ReturnType<typeof classSeat>>;
type Door = {
  /** Runs before the interleave: what the door needs in place. */
  prepare?: (seat: Seat) => Promise<void>;
  /** The door itself; it releases the seat or ends the class. */
  run: (seat: Seat) => Promise<void>;
  /** Its owed refund's key starts with this. */
  keyPrefix: string;
  /** What the seat is owed in all. */
  owedPaise: number;
};

const ban: Door = {
  run: async (seat) => {
    await banLearner(seat.userId);
  },
  keyPrefix: "moderation:",
  owedPaise: UNDELIVERED,
};

const lapse: Door = {
  prepare: async (seat) => {
    await removeAttendeeForConduct({
      appointmentId: seat.cls.appointmentId,
      targetUserId: seat.userId,
      actorUserId: seat.host.userId,
      reason: "HARASSMENT",
      authorizeTx: async () => true,
      note: "Abusive messages in chat",
    });
  },
  run: async () => {
    const errors: string[] = [];
    await sweepConductRemovalDeadlines({
      limit: 500,
      now: new Date(Date.now() + 73 * HOUR_MS),
      errors,
    });
  },
  keyPrefix: "conduct-removal:",
  owedPaise: UNDELIVERED,
};

const seriesCancel: Door = {
  run: async (seat) => {
    expect((await hostCancels(seat.host, seat.cls.appointmentId)).status).toBe(
      200,
    );
  },
  keyPrefix: "event-cancel:",
  owedPaise: UNDELIVERED,
};

/** Sessions 3 and 4 held, 5 to 8 never scheduled: class end owes ₹4,000. */
const classEnd: Door = {
  prepare: async (seat) => {
    await holdNextSessions(seat.cls.appointmentId, 2);
    await prisma.appointmentOccurrence.deleteMany({
      where: {
        appointmentId: seat.cls.appointmentId,
        completionStatus: "SCHEDULED",
      },
    });
  },
  run: async () => {
    await autoCompleteAppointments({ startedAt: Date.now() });
  },
  keyPrefix: "class-end:",
  owedPaise: 4 * UNIT,
};

/** What the payment's refunds come to, and how the hand refund recorded itself. */
async function outcome(paymentId: string, door: Door) {
  const refunds = await refundsOf(paymentId);
  const hand = refunds.find((r) => r.dedupeKey?.startsWith("ops:"));
  return {
    totalPaise: refunds.reduce((sum, r) => sum + r.amountPaise, 0),
    hand: hand
      ? { amountPaise: hand.amountPaise, metadata: hand.metadata }
      : null,
    doorPaise: refunds
      .filter((r) => r.dedupeKey?.startsWith(door.keyPrefix))
      .reduce((sum, r) => sum + r.amountPaise, 0),
  };
}

/** Owed in all, of which the hand refund settled ₹1,000 of the door's stamped refund. */
const settledOnce = (door: Door) => ({
  totalPaise: door.owedPaise,
  hand: {
    amountPaise: UNIT,
    metadata: expect.objectContaining({
      settledOwed: expect.objectContaining({
        key: expect.stringMatching(new RegExp(`^${door.keyPrefix}`)),
        settledPaise: UNIT,
      }),
    }),
  },
  doorPaise: door.owedPaise - UNIT,
});

describe.each([
  ["a ban of the learner", ban],
  ["the conduct-removal lapse", lapse],
  ["the host's series cancel", seriesCancel],
])("%s holds the payment row while the hand refund is reserved", (_, door) => {
  it("the refund waits for the door's commit, then sees its owed refund and settles ₹1,000 of it", async () => {
    const seat = await classSeat();
    await door.prepare?.(seat);
    failNextDrive(seat.paymentId);
    const holder = await gateHolder();
    try {
      await holder.hold("release", seat.paymentId);
      const released = door.run(seat);
      const doorPid = await holder.waiterAtGate();
      const handed = issue({ paymentId: seat.paymentId, amountPaise: UNIT });
      const behind = await holder.waiterBehind(doorPid);
      expect(behind.query).toMatch(/INSERT INTO "public"."Refund"/);
      await holder.letGo("release");
      await released;
      expect((await handed).status).toBe(200);
    } finally {
      await holder.end();
    }
    await sweepNow(seat.paymentId);
    await sweepNow(seat.paymentId);

    expect(await outcome(seat.paymentId, door)).toEqual(settledOnce(door));
  });
});

describe.each([
  ["a ban of the learner", ban],
  ["the conduct-removal lapse", lapse],
  ["the host's series cancel", seriesCancel],
  ["class end", classEnd],
])("%s commits while the hand refund's reservation is open", (_, door) => {
  it("the reservation is retried on the door's commit, sees its owed refund and settles ₹1,000 of it", async () => {
    const seat = await classSeat();
    await door.prepare?.(seat);
    failNextDrive(seat.paymentId);
    const holder = await gateHolder();
    try {
      await holder.hold("refund", seat.paymentId);
      const handed = issue({ paymentId: seat.paymentId, amountPaise: UNIT });
      await holder.waiterAtGate();
      await door.run(seat);
      await holder.letGo("refund");
      expect((await handed).status).toBe(200);
    } finally {
      await holder.end();
    }
    await sweepNow(seat.paymentId);
    await sweepNow(seat.paymentId);

    expect(await outcome(seat.paymentId, door)).toEqual(settledOnce(door));
  });
});
