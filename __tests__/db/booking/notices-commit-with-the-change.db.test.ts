/**
 * A required notice is written in the same transaction as the cancel or removal it reports, on real Postgres: the
 * change stands only with its notice, and each is told once, whatever the refund that follows does.
 */
import { noticesOf } from "./harness-notice-commits";
import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { POST as cancelRoute } from "../../../app/api/appointments/[appointmentId]/cancel/route";
import { removeAttendeeForConduct } from "../../../lib/booking/conduct-removal";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";
import { liftBlockTx } from "../../../lib/booking/seat-removal-lift";
import { mapLearnerEvents } from "../../../lib/appointments/map-learner";
import { readLearnerEvents } from "../../../lib/data/learner-events-read";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "./harness";
import { shownCancelBody } from "./harness-cancel-quote";
import { refundDoor, stageFault } from "./harness-edges";
import { refundOnRowsEachTest } from "./harness-refunds";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import { sessionUser } from "./harness-session";
import { seedUser } from "../seed";

refundOnRowsEachTest();
beforeEach(() => {
  stageFault.emailType = null;
});
const CANCELLED = "APPOINTMENT_CANCELLED";

const signIn = (host: { userId: string; expertProfileId: string }) => {
  sessionUser.current = {
    id: host.userId,
    role: "EXPERT",
    learnerProfileId: null,
    expertProfileId: host.expertProfileId,
    name: "Rohan",
  };
};

async function expertCancels(appointmentId: string) {
  const shown = await shownCancelBody(appointmentId);
  return cancelRoute(
    new NextRequest(
      `http://localhost/api/appointments/${appointmentId}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({ reason: "SCHEDULE_CONFLICT", ...shown }),
      },
    ),
    { params: Promise.resolve({ appointmentId }) },
  );
}

/** A paid ₹1,000 consultation five days ahead, its expert signed in. */
async function paidConsultation() {
  const host = await seedHost();
  const buyer = await seedLearner();
  const startsAt = futureAt(5, 9);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null, amount: 100_000 },
    },
  );
  signIn(host);
  return { ...booking, buyer, paymentId: booking.payment!.id };
}

/** A webinar with one paid ₹500 seat, its expert signed in. */
async function paidSeat() {
  const webinar = await seedWebinar();
  const { buyer, payment } = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
  });
  signIn(webinar.host);
  return { webinar, buyer, paymentId: payment.id };
}

const seatStatus = async (appointmentId: string, userId: string) =>
  (
    await prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId, userId },
      select: { status: true },
    })
  ).status;

const owedKey = async (id: string) =>
  (
    await prisma.payment.findUniqueOrThrow({
      where: { id },
      select: { refundOwedKey: true },
    })
  ).refundOwedKey;

describe("an expert's cancel", () => {
  it("does not stand when its notice can't be written", async () => {
    const booking = await paidConsultation();
    stageFault.emailType = CANCELLED;

    expect((await expertCancels(booking.appointmentId)).status).toBe(500);

    const { status } = await prisma.consultation.findUniqueOrThrow({
      where: { id: booking.consultationId! },
    });
    expect(status).toBe("APPROVED");
    expect(await owedKey(booking.paymentId)).toBeNull();
    expect(await noticesOf(booking.appointmentId)).toEqual({
      bells: [],
      emails: [],
    });
  });

  it("tells each side once, and the learner what goes back to them, though the refund then fails", async () => {
    const booking = await paidConsultation();
    refundDoor.refundBookingPayment.mockRejectedValue(new Error("gateway"));

    expect((await expertCancels(booking.appointmentId)).status).toBe(200);

    const { bells, emails } = await noticesOf(booking.appointmentId);
    expect(bells.flatMap((b) => b.recipients)).toHaveLength(2);
    expect(emails).toHaveLength(2);
    const learners = emails.find(
      (e) => e.deliveryUserId === booking.buyer.userId,
    );
    expect(learners).toMatchObject({
      deliveryCategory: null,
      htmlBody: expect.stringContaining(
        "Your ₹1,000.00 refund goes back to the card, bank account or UPI you paid with",
      ),
    });
    expect(
      emails.find((e) => e.deliveryUserId !== booking.buyer.userId)?.htmlBody,
    ).not.toContain("₹1,000.00");
  });
});

describe("a whole webinar's cancel", () => {
  it("does not stand when its seats can't be told", async () => {
    const { webinar, buyer, paymentId } = await paidSeat();
    stageFault.emailType = CANCELLED;

    expect((await expertCancels(webinar.appointmentId)).status).toBe(500);

    expect(await seatStatus(webinar.appointmentId, buyer.userId)).toBe(
      "CONFIRMED",
    );
    expect(await owedKey(paymentId)).toBeNull();
  });

  it("tells each seat once, with its money", async () => {
    const { webinar, buyer } = await paidSeat();

    expect((await expertCancels(webinar.appointmentId)).status).toBe(200);

    const { bells, emails } = await noticesOf(webinar.appointmentId);
    expect(
      bells.flatMap((b) => b.recipients).filter((id) => id === buyer.userId),
    ).toHaveLength(1);
    expect(
      emails.filter((e) => e.deliveryUserId === buyer.userId),
    ).toMatchObject([
      {
        htmlBody: expect.stringContaining(
          "Your full refund for this event goes back to the card, bank account or UPI you paid with",
        ),
      },
    ]);
  });
});

/** The two disputes that stop a refund: one the bank still decides, and a lost one whose figure has not come. */
const STOPPING = [
  ["the bank is deciding", { status: "NEEDS_RESPONSE" as const }],
  [
    "was lost, with no word yet of what the bank took",
    { status: "LOST" as const, decidedAt: new Date() },
  ],
] as const;
const dispute = (paymentId: string, as: (typeof STOPPING)[number][1]) =>
  prisma.dispute.create({
    data: {
      paymentId,
      disputeId: `disp_${paymentId}`,
      amountPaise: BigInt(50_000),
      reason: "goods_not_received",
      paymentGateway: "RAZORPAY",
      ...as,
    },
  });
const WAITS = "your refund waits for the bank";

it.each(STOPPING)(
  "a seat of a cancelled event whose payment dispute %s reads that its refund waits",
  async (_when, as) => {
    const { webinar, buyer, paymentId } = await paidSeat();
    await dispute(paymentId, as);

    expect((await expertCancels(webinar.appointmentId)).status).toBe(200);

    const { emails } = await noticesOf(webinar.appointmentId);
    const html = emails.find(
      (e) => e.deliveryUserId === buyer.userId,
    )?.htmlBody;
    expect(html).toContain(WAITS);
    expect(html).not.toContain("working days");
  },
);

describe("a host's removal of a seat", () => {
  const remove = (
    seat: Awaited<ReturnType<typeof paidSeat>>,
    actorUserId = seat.webinar.host.userId,
  ) =>
    leaveEventSeat({
      kind: "webinar",
      eventId: seat.webinar.webinarId,
      userId: seat.buyer.userId,
      actorUserId,
      isSelfLeave: false,
    });
  /** What the learner's bookings list says of the seat. */
  const listLine = async ({ buyer }: Awaited<ReturnType<typeof paidSeat>>) => {
    const { id } = await prisma.learnerProfile.findUniqueOrThrow({
      where: { userId: buyer.userId },
      select: { id: true },
    });
    const rows = mapLearnerEvents(
      await readLearnerEvents(id, { kind: "personal" }),
      new Date(),
    );
    return rows[0]?.meta;
  };

  it("does not stand when its notice can't be written", async () => {
    const seat = await paidSeat();
    stageFault.emailType = CANCELLED;

    await expect(remove(seat)).rejects.toThrow("outbox write failed");

    expect(
      await seatStatus(seat.webinar.appointmentId, seat.buyer.userId),
    ).toBe("CONFIRMED");
    expect(await owedKey(seat.paymentId)).toBeNull();
  });

  it("tells the learner once, in the bell and by email, with the refund", async () => {
    const seat = await paidSeat();

    await remove(seat);

    const { bells, emails } = await noticesOf(seat.webinar.appointmentId);
    expect(bells).toMatchObject([
      { recipients: [seat.buyer.userId], payload: { seatRemoved: true } },
    ]);
    expect(emails).toMatchObject([
      {
        deliveryUserId: seat.buyer.userId,
        deliveryCategory: null,
        htmlBody: expect.stringContaining("Your ₹500.00 refund goes back"),
      },
    ]);
  });

  it.each(STOPPING)(
    "whose payment dispute %s reads that its refund waits",
    async (_when, as) => {
      const seat = await paidSeat();
      await dispute(seat.paymentId, as);

      await remove(seat);

      const { emails } = await noticesOf(seat.webinar.appointmentId);
      expect(emails).toHaveLength(1);
      expect(emails[0].htmlBody).toContain(WAITS);
      expect(emails[0].htmlBody).not.toContain("working days");
    },
  );

  it("by our own team names us, never the host, in the bell, the email and the list", async () => {
    const seat = await paidSeat();
    const staff = await seedUser("STAFF");
    await remove(seat, staff.userId);

    const { bells, emails } = await noticesOf(seat.webinar.appointmentId);
    expect(bells[0].payload).toMatchObject({ cancelledBy: "The platform" });
    expect(emails[0].htmlBody).toContain("Familiarise removed you from");
    expect(emails[0].htmlBody).not.toContain("Database tier expert");
    expect(await listLine(seat)).toMatch(
      /^You were removed from this event on /,
    );
  });

  it("is named in the list, and still is once the host allows them back", async () => {
    const seat = await paidSeat();
    await remove(seat);
    const line = await listLine(seat);
    expect(line).toMatch(/^The host removed you from this event on /);

    await prisma.$transaction((tx) =>
      liftBlockTx(tx, {
        appointmentId: seat.webinar.appointmentId,
        userId: seat.buyer.userId,
        actorUserId: seat.webinar.host.userId,
      }),
    );
    expect(await listLine(seat)).toBe(line);
  });

  it("for conduct does not stand when its notice can't be written, and tells the learner once", async () => {
    const seat = await paidSeat();
    const forConduct = () =>
      removeAttendeeForConduct({
        appointmentId: seat.webinar.appointmentId,
        targetUserId: seat.buyer.userId,
        actorUserId: seat.webinar.host.userId,
        reason: "DISRUPTIVE",
        authorizeTx: async () => true,
      });
    stageFault.emailType = CANCELLED;
    await expect(forConduct()).rejects.toThrow("outbox write failed");
    expect(
      await seatStatus(seat.webinar.appointmentId, seat.buyer.userId),
    ).toBe("CONFIRMED");

    stageFault.emailType = null;
    const removed = await forConduct();

    const { bells, emails } = await noticesOf(seat.webinar.appointmentId);
    expect(bells).toHaveLength(1);
    expect(emails).toMatchObject([
      { htmlBody: expect.stringContaining(removed!.caseReference) },
    ]);
  });
});
