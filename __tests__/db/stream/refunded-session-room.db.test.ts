/**
 * A class session the seat got back in full, or is still owed, closes that
 * session's room for the learner and no other room, on real Postgres through the
 * real join route and the pre-add of paid seats to open rooms.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "../booking/harness";
import {
  acceptedCoInstructor,
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import { inRoom, openExtra, openRoom, openRooms } from "./harness-open-rooms";

vi.mock("../../../lib/stream-client", async () =>
  (
    await vi.importActual<typeof import("./harness-open-rooms")>(
      "./harness-open-rooms",
    )
  ).openRoomsClient(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/compliance/dpdp")>(
    "../../../lib/compliance/dpdp",
  )),
  checkConsent: async () => true,
}));
vi.mock("../../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: async () => ({ users: {}, droppedIds: [] }),
}));
const mockCaller = vi.hoisted(() => ({ id: "" }));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: { id: mockCaller.id } } }),
}));

import { POST as join } from "../../../app/api/meetings/[meetingId]/join/route";
import {
  endClassEarly,
  previewClassEndEarly,
} from "../../../lib/booking/class-end-early";
import {
  occurrenceRefundKey,
  readHostedClass,
} from "../../../lib/booking/class-sessions";
import { incidentRefundKey } from "../../../lib/booking/incident-keys";
import { addPaidSeatsToOpenCalls } from "../../../lib/meetings/seat-call-members";

const SHAPE = { price: 400_000, sessions: 4, delivered: 2 };
const UNIT = 100_000;
const CLOSED =
  "This session was refunded to you, so its room is closed for you. Your other sessions are not affected.";

beforeEach(() => openRooms.clear());

/** A session's room with the host in it, the session starting `inMinutes` from now. */
async function roomOf(
  occurrenceId: string,
  hostUserId: string,
  inMinutes: number,
) {
  const startsAt = new Date(Date.now() + inMinutes * 60_000);
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
  return openRoom(occurrenceId, [hostUserId]);
}

/** A card seat on a class of four whose session 3 the host cancelled, and the room of its make-up. */
async function seatOnMakeUp() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  const buyer = await seatClassBuyer(cls, SHAPE);
  const [, , session3, session4] = cls.occurrenceIds;
  await prisma.appointmentOccurrence.update({
    where: { id: session3 },
    data: { completionStatus: "CANCELLED", hostCancelledAt: new Date() },
  });
  const startsAt = new Date(Date.now() + 12 * HOUR_MS);
  const makeUp = await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: cls.appointmentId,
      ordinal: 3,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR_MS),
      isTentative: false,
      expertProfileId: host.expertProfileId,
    },
    select: { id: true },
  });
  const room = await roomOf(makeUp.id, host.userId, -58);
  return { host, cls, ...buyer, session3, session4, room };
}

type Seat = Awaited<ReturnType<typeof seatOnMakeUp>>;

const refund = (
  paymentId: string,
  data: { dedupeKey: string; amountPaise?: number; metadata?: object },
) =>
  prisma.refund.create({
    data: {
      paymentId,
      refundId: `rfnd_dbtier_${randomUUID()}`,
      amountPaise: UNIT,
      status: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
      ...data,
    },
    select: { id: true },
  });

async function joinAs(userId: string, callId: string) {
  mockCaller.id = userId;
  const res = await join(
    new NextRequest(`http://localhost/api/meetings/${callId}/join`, {
      method: "POST",
    }),
    { params: Promise.resolve({ meetingId: callId }) },
  );
  return { status: res.status, body: await res.json() };
}

const refused = { status: 403, body: { error: CLOSED } };

describe("a class session returned to a seat in full", () => {
  it.each<[string, (s: Seat) => Promise<unknown>]>([
    [
      "refunded under the original session's key",
      (s) =>
        refund(s.paymentId, {
          dedupeKey: occurrenceRefundKey(s.session3, s.paymentId),
        }),
    ],
    [
      "returned by a platform incident",
      (s) =>
        refund(s.paymentId, {
          dedupeKey: incidentRefundKey(randomUUID(), s.session3, s.userId),
        }),
    ],
    [
      "owed and not sent yet",
      (s) =>
        prisma.payment.update({
          where: { id: s.paymentId },
          data: {
            refundOwedKey: occurrenceRefundKey(s.session3, s.paymentId),
            refundOwedPaise: BigInt(UNIT),
            refundOwedReason: "database tier",
            refundOwedAt: new Date(),
          },
        }),
    ],
  ])(
    "%s: its make-up's room refuses the learner and adds them to no list; session 4's admits them",
    async (_, give) => {
      const s = await seatOnMakeUp();
      const room4 = await roomOf(s.session4, s.host.userId, 3);
      await give(s);

      expect(await joinAs(s.userId, s.room)).toMatchObject(refused);
      await addPaidSeatsToOpenCalls(s.cls.appointmentId);
      expect(inRoom(s.room)).toEqual([s.host.userId]);
      expect(inRoom(room4)).toContain(s.userId);
      expect(await joinAs(s.userId, room4)).toMatchObject({ status: 200 });
    },
  );

  it("sessions a host's early end gave back: neither the cancelled one's room nor one still ahead admits the learner", async () => {
    const s = await seatOnMakeUp();
    // The make-up was cancelled too, and its time is over.
    await prisma.appointmentOccurrence.updateMany({
      where: { appointmentId: s.cls.appointmentId, ordinal: 3 },
      data: {
        startsAt: new Date(Date.now() - 4 * HOUR_MS),
        endsAt: new Date(Date.now() - 3 * HOUR_MS),
        completionStatus: "CANCELLED",
        hostCancelledAt: new Date(),
      },
    });
    const room4 = await roomOf(s.session4, s.host.userId, 120);
    const hosted = await readHostedClass(s.cls.appointmentId);
    if (!hosted.found) throw new Error("class not seeded");
    await endClassEarly({
      hosted,
      actorUserId: s.host.userId,
      byExpert: true,
      expectedRefundPaise:
        (await previewClassEndEarly(hosted)).refundPaise ?? -1,
    });

    // Time passes to session 4's join window.
    await prisma.appointmentOccurrence.update({
      where: { id: s.session4 },
      data: { startsAt: new Date(Date.now() + 3 * 60_000) },
    });
    for (const room of [s.room, room4]) {
      expect(await joinAs(s.userId, room)).toMatchObject(refused);
    }
    await addPaidSeatsToOpenCalls(s.cls.appointmentId);
    expect(inRoom(s.room)).toEqual([s.host.userId]);
    expect(inRoom(room4)).toEqual([s.host.userId]);
  });

  it("a refund that failed at the bank opens the room again", async () => {
    const s = await seatOnMakeUp();
    const { id } = await refund(s.paymentId, {
      dedupeKey: occurrenceRefundKey(s.session3, s.paymentId),
    });
    await prisma.refund.update({ where: { id }, data: { status: "FAILED" } });

    expect(await joinAs(s.userId, s.room)).toMatchObject({ status: 200 });
  });

  it("a part of the session returned keeps the room open", async () => {
    const s = await seatOnMakeUp();
    await refund(s.paymentId, {
      dedupeKey: `ops:${randomUUID()}`,
      amountPaise: 25_000,
      metadata: {
        paysSession: {
          key: occurrenceRefundKey(s.session3, s.paymentId),
          paise: 25_000,
        },
      },
    });

    expect(await joinAs(s.userId, s.room)).toMatchObject({ status: 200 });
    await addPaidSeatsToOpenCalls(s.cls.appointmentId);
    expect(inRoom(s.room)).toContain(s.userId);
  });

  it("the host, a co-host who also holds a refunded seat and the class's extra session are not affected", async () => {
    const s = await seatOnMakeUp();
    const cohost = await acceptedCoInstructor(s.cls.classId);
    await prisma.appointmentParticipant.updateMany({
      where: { paymentId: s.paymentId },
      data: { userId: cohost.userId },
    });
    const learner = await seatClassBuyer(s.cls, SHAPE);
    for (const paymentId of [s.paymentId, learner.paymentId]) {
      await refund(paymentId, {
        dedupeKey: occurrenceRefundKey(s.session3, paymentId),
      });
    }
    // The extra's one session is number 1 of its own, not the class's session 1.
    await refund(learner.paymentId, {
      dedupeKey: occurrenceRefundKey(s.cls.occurrenceIds[0], learner.paymentId),
    });
    const extra = await openExtra(s.cls.appointmentId, cohost, []);

    expect(await joinAs(s.host.userId, s.room)).toMatchObject({ status: 200 });
    expect(await joinAs(cohost.userId, s.room)).toMatchObject({ status: 200 });
    await addPaidSeatsToOpenCalls(s.cls.appointmentId);
    expect(inRoom(extra.callId)).toContain(learner.userId);
    expect(await joinAs(learner.userId, extra.callId)).toMatchObject({
      status: 200,
    });
  });
});
