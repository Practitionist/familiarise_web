/**
 * Who the recording-ready notice reaches, on real Postgres: exactly the live
 * seats the playback route lets play the recording, and each of them once.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).markupEmailMock(),
);

import type { Prisma } from "@prisma/client";
import {
  paidParticipant,
  transitionParticipant,
} from "../../../lib/booking/participants";
import { readRecordingLibrary } from "../../../lib/data/recording-library";
import { parseLibraryQuery } from "../../../lib/library/library-query";
import {
  AUTO_REFUND_PENDING_PREFIX,
  MANUAL_RECOVERY_PREFIX,
} from "../../../lib/payments/webhooks/auto-refund-marker";
import prisma from "../../../lib/prisma";
import { NOVU_WORKFLOWS } from "../../../lib/novu/workflows";
import { stageAndSendRecordingReadyNotifications } from "../../../lib/stream/recording-handlers";
import { viewerPlaybackAccess } from "../../../lib/stream/recording-slots";
import { HOUR_MS, seedHost } from "../booking/harness";
import {
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import { seedHeldSeat, seedWebinar } from "../booking/harness-seats";

const PAID = { status: "SUCCEEDED" as const, expiresAt: null };
const DAY_MS = 24 * HOUR_MS;
const IN_CHECKOUT = {
  status: "PENDING" as const,
  expiresAt: new Date(Date.now() + HOUR_MS),
};

const refund = (paymentId: string, paise: number) =>
  prisma.refund.create({
    data: {
      paymentId,
      amountPaise: paise,
      status: "PENDING",
      reason: "Database tier refund",
      paymentGateway: "RAZORPAY",
      refundId: `rfnd_dbtier_${paymentId}`,
    },
  });

/** A READY recording of the booking's first session. */
async function seedRecording(appointmentId: string) {
  const session = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId, ordinal: 1 },
    select: { id: true, endsAt: true },
  });
  const meeting = await prisma.meeting.create({
    data: {
      streamCallId: `call-${session.id}`,
      appointmentOccurrenceId: session.id,
      endedAt: session.endsAt,
    },
  });
  const recording = await prisma.recording.create({
    data: {
      title: "Database tier recording",
      durationInMinutes: 60,
      recordedAt: session.endsAt,
      streamRecordingId: `${session.id}.mp4`,
      meetingId: meeting.id,
    },
  });
  return recording.id;
}

/** Every person the ready bell and the ready email were staged for, repeats included. */
async function announcedTo(recordingId: string) {
  const bells = await prisma.notificationOutbox.findMany({
    where: {
      workflowId: NOVU_WORKFLOWS.RECORDING_AVAILABLE,
      entityRef: `recording:${recordingId}`,
    },
    select: { recipients: true },
  });
  const claims = await prisma.idempotencyRecord.findMany({
    where: {
      scope: "stream.recording-ready",
      key: { startsWith: `recording-ready:${recordingId}:` },
    },
    select: { userId: true },
  });
  return {
    bells: bells.flatMap((b) => b.recipients).toSorted(),
    emails: claims.map((c) => c.userId).toSorted(),
  };
}

const plays = async (
  userId: string,
  recordingId: string,
  appointmentId: string,
) =>
  (
    await viewerPlaybackAccess(userId, {
      id: recordingId,
      appointmentId,
      ordinal: 1,
      expired: false,
    })
  ).allowed;

it("tells the webinar seats that may play the recording, and no seat still in checkout", async () => {
  const webinar = await seedWebinar({
    capacity: 20,
    startsAt: new Date(Date.now() - 3 * HOUR_MS),
  });
  const { appointmentId } = webinar;
  const paid = (await seedHeldSeat(webinar, PAID)).buyer.userId;
  const inCheckout = (await seedHeldSeat(webinar, IN_CHECKOUT)).buyer.userId;
  const refunded = await seedHeldSeat(webinar, PAID);
  await refund(refunded.payment.id, Number(refunded.payment.amountPaise));
  const recordingId = await seedRecording(appointmentId);

  await stageAndSendRecordingReadyNotifications(
    { id: appointmentId, webinar: { id: webinar.webinarId } },
    recordingId,
  );

  const told = [paid, webinar.host.userId].toSorted();
  expect(await announcedTo(recordingId)).toEqual({ bells: told, emails: told });
  for (const [userId, allowed] of [
    [paid, true],
    [webinar.host.userId, true],
    [inCheckout, false],
    [refunded.buyer.userId, false],
  ] as const) {
    expect(await plays(userId, recordingId, appointmentId)).toBe(allowed);
  }
});

it("seats paid after the recording was announced are told by the next pass, and nobody twice", async () => {
  const webinar = await seedWebinar({
    capacity: 20,
    startsAt: new Date(Date.now() - 3 * HOUR_MS),
  });
  const appointment = {
    id: webinar.appointmentId,
    webinar: { id: webinar.webinarId },
  };
  const paid = (await seedHeldSeat(webinar, PAID)).buyer.userId;
  const late = await seedHeldSeat(webinar, IN_CHECKOUT);
  const recordingId = await seedRecording(webinar.appointmentId);
  await stageAndSendRecordingReadyNotifications(appointment, recordingId);

  await prisma.payment.update({
    where: { id: late.payment.id },
    data: { paymentStatus: "SUCCEEDED" },
  });
  await prisma.appointmentParticipant.updateMany({
    where: { paymentId: late.payment.id },
    data: { status: "CONFIRMED" },
  });
  const later = await seedHeldSeat(webinar, PAID);
  await stageAndSendRecordingReadyNotifications(appointment, recordingId);
  await stageAndSendRecordingReadyNotifications(appointment, recordingId);

  const once = [
    paid,
    late.buyer.userId,
    later.buyer.userId,
    webinar.host.userId,
  ].toSorted();
  expect(await announcedTo(recordingId)).toEqual({ bells: once, emails: once });
});

type SeatShape = {
  seat: "HELD" | "CONFIRMED" | "CANCELLED";
  payment?: Prisma.PaymentUncheckedUpdateInput;
  refundPaise?: number;
  /** The seat was confirmed before, as a recovery's capture confirms it. */
  confirmedBefore?: boolean;
};
const PENDING_RETURN = `${AUTO_REFUND_PENDING_PREFIX} capture amount 1p`;

it.each<[string, SeatShape, { room: boolean; plays: boolean }]>([
  ["a confirmed seat", { seat: "CONFIRMED" }, { room: true, plays: true }],
  [
    "a held seat whose capture settled",
    { seat: "HELD" },
    { room: true, plays: true },
  ],
  [
    "a held seat whose capture is going back",
    { seat: "HELD", payment: { description: PENDING_RETURN } },
    { room: false, plays: false },
  ],
  [
    "a held seat whose payment owes a refund",
    { seat: "HELD", payment: { refundOwedKey: "seat-leave:db-tier" } },
    { room: false, plays: false },
  ],
  [
    "a confirmed seat whose payment did not succeed",
    { seat: "CONFIRMED", payment: { paymentStatus: "FAILED" } },
    { room: false, plays: false },
  ],
  [
    "a confirmed seat refunded in part",
    { seat: "CONFIRMED", refundPaise: 10_000 },
    { room: true, plays: true },
  ],
  [
    "a seat left with part of its payment kept",
    { seat: "CANCELLED", refundPaise: 10_000 },
    { room: false, plays: true },
  ],
  [
    "a seat staff recovered, since left with part of its payment kept",
    {
      seat: "CANCELLED",
      payment: { description: `${MANUAL_RECOVERY_PREFIX} capture unlinked` },
      refundPaise: 10_000,
      confirmedBefore: true,
    },
    { room: false, plays: true },
  ],
  [
    "a released seat whose capture is still left to staff",
    {
      seat: "CANCELLED",
      payment: { description: `${MANUAL_RECOVERY_PREFIX} capture unlinked` },
    },
    { room: false, plays: false },
  ],
  [
    "a seat left and refunded in full",
    { seat: "CANCELLED", refundPaise: 50_000 },
    { room: false, plays: false },
  ],
  [
    "a released seat whose late capture is going back",
    { seat: "CANCELLED", payment: { description: PENDING_RETURN } },
    { room: false, plays: false },
  ],
])(
  "recordings follow the same seat rule as the room: %s",
  async (_name, shape, expected) => {
    const webinar = await seedWebinar({
      capacity: 20,
      startsAt: new Date(Date.now() - 3 * HOUR_MS),
    });
    const { appointmentId } = webinar;
    const { buyer, payment } = await seedHeldSeat(webinar, PAID);
    const { userId } = buyer;
    await prisma.payment.update({
      where: { id: payment.id },
      data: shape.payment ?? {},
    });
    if (shape.confirmedBefore) {
      await prisma.appointmentParticipant.updateMany({
        where: { paymentId: payment.id },
        data: { status: "HELD" },
      });
      await prisma.$transaction((tx) =>
        transitionParticipant(tx, { paymentId: payment.id }, "CONFIRMED", {
          history: { reason: "registered", actorUserId: userId },
        }),
      );
    }
    await prisma.appointmentParticipant.updateMany({
      where: { paymentId: payment.id },
      data: { status: shape.seat },
    });
    if (shape.refundPaise) await refund(payment.id, shape.refundPaise);
    const recordingId = await seedRecording(appointmentId);

    await stageAndSendRecordingReadyNotifications(
      { id: appointmentId, webinar: { id: webinar.webinarId } },
      recordingId,
    );

    const inRoom = await prisma.appointmentParticipant.count({
      where: { appointmentId, ...paidParticipant(userId) },
    });
    const library = await readRecordingLibrary({
      userId,
      owner: { kind: "personal", side: "learner" },
      query: parseLibraryQuery(() => null),
    });
    const { bells } = await announcedTo(recordingId);
    expect({
      room: inRoom === 1,
      plays: await plays(userId, recordingId, appointmentId),
      told: bells.includes(userId),
      inLibrary: library.total === 1,
    }).toEqual({ ...expected, told: expected.room, inLibrary: expected.room });
  },
);

describe("a class that hides past sessions from late joiners", () => {
  const joined = (paymentId: string, daysAgo: number) =>
    prisma.appointmentParticipant.updateMany({
      where: { paymentId },
      data: { holdStartedAt: new Date(Date.now() - daysAgo * DAY_MS) },
    });

  /** Its first session ran ten days ago; one seat was bought before it and one five days ago. */
  async function seedLateJoined() {
    const shape = { price: 80_000, sessions: 2, delivered: 1 };
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, shape);
    const early = await seatClassBuyer(cls, shape);
    const late = await seatClassBuyer(cls, shape);
    await joined(late.paymentId, 5);
    const { classPlanId } = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { classPlanId: true },
    });
    await prisma.classPlan.update({
      where: { id: classPlanId },
      data: { lateJoinersGetPastRecordings: false },
    });
    return { host, cls, early, late };
  }
  const announce = (
    cls: { appointmentId: string; classId: string },
    recordingId: string,
  ) =>
    stageAndSendRecordingReadyNotifications(
      { id: cls.appointmentId, class: { id: cls.classId } },
      recordingId,
    );

  it("does not announce an earlier session to them", async () => {
    const { host, cls, early, late } = await seedLateJoined();
    const recordingId = await seedRecording(cls.appointmentId);

    await announce(cls, recordingId);

    const told = [early.userId, host.userId].toSorted();
    expect(await announcedTo(recordingId)).toEqual({
      bells: told,
      emails: told,
    });
    expect(await plays(early.userId, recordingId, cls.appointmentId)).toBe(
      true,
    );
    expect(await plays(late.userId, recordingId, cls.appointmentId)).toBe(
      false,
    );
  });

  it("announces it to a seat that joined before its make-up, which plays both parts", async () => {
    const { host, cls, early, late } = await seedLateJoined();
    const recordingId = await seedRecording(cls.appointmentId);
    await prisma.appointmentOccurrence.update({
      where: { id: cls.occurrenceIds[0] },
      data: { completionStatus: "VOIDED", voidedAt: new Date() },
    });
    const startsAt = new Date(Date.now() - 2 * DAY_MS);
    await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: cls.appointmentId,
        ordinal: 1,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: "COMPLETED",
      },
    });
    const afterMakeUp = await seatClassBuyer(cls, {
      price: 80_000,
      sessions: 2,
    });
    await joined(afterMakeUp.paymentId, 1);

    await announce(cls, recordingId);

    const told = [early.userId, late.userId, host.userId].toSorted();
    expect(await announcedTo(recordingId)).toEqual({
      bells: told,
      emails: told,
    });
    expect(await plays(late.userId, recordingId, cls.appointmentId)).toBe(true);
    expect(
      await plays(afterMakeUp.userId, recordingId, cls.appointmentId),
    ).toBe(false);
  });
});

it("an extra session's recording reaches the class's learners, in their library and notices, and a later joiner only while the class shows past ones", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: 8_000,
    sessions: 4,
    delivered: 2,
  });
  const showPast = (lateJoinersGetPastRecordings: boolean) =>
    prisma.class.update({
      where: { id: cls.classId },
      data: { classPlan: { update: { lateJoinersGetPastRecordings } } },
    });
  const ran = new Date(Date.now() - 2 * DAY_MS);
  const joined = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY_MS);
  const buy = async (daysAgo: number) => {
    const { userId, paymentId } = await seatClassBuyer(cls, {
      price: 8_000,
      sessions: 4,
    });
    const at = joined(daysAgo);
    await prisma.payment.update({
      where: { id: paymentId },
      data: { createdAt: at },
    });
    await prisma.appointmentParticipant.updateMany({
      where: { paymentId },
      data: { createdAt: at, holdStartedAt: at },
    });
    return { userId, paymentId };
  };
  const { userId: early, paymentId } = await buy(9);
  const { userId: late } = await buy(1);
  const extra = await prisma.appointment.create({
    data: {
      appointmentType: "EXTRA_SESSION",
      extraOfAppointmentId: cls.appointmentId,
      occurrences: {
        create: {
          ordinal: 1,
          startsAt: ran,
          endsAt: new Date(ran.getTime() + HOUR_MS),
          isTentative: false,
          expertProfileId: host.expertProfileId,
          completionStatus: "COMPLETED",
          outcome: "HELD",
        },
      },
    },
    include: { extraOf: { include: { class: true, mentorship: true } } },
  });
  const recordingId = await seedRecording(extra.id);
  const audience = { ...extra, class: extra.extraOf!.class };

  await showPast(false);
  await stageAndSendRecordingReadyNotifications(audience, recordingId);
  const told = await announcedTo(recordingId);
  expect(told.bells).toContain(early);
  expect(told.bells).not.toContain(late);
  expect(await plays(early, recordingId, extra.id)).toBe(true);
  expect(await plays(late, recordingId, extra.id)).toBe(false);

  await showPast(true);
  expect(await plays(late, recordingId, extra.id)).toBe(true);

  for (const [userId, side] of [
    [early, "learner"],
    [host.userId, "expert"],
  ] as const) {
    const { groups } = await readRecordingLibrary({
      userId,
      owner: { kind: "personal", side },
      query: parseLibraryQuery((key) => (key === "kind" ? "CLASS" : null)),
    });
    const group = groups.find((g) => g.session.appointmentId === extra.id);
    expect(group?.session).toMatchObject({
      kind: "CLASS",
      bookingId: cls.appointmentId,
    });
    expect(group?.files.map((file) => file.title)).toEqual(["Extra 1"]);
  }

  // The seat on the class is what counts, not a copy left on the extra.
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: extra.id,
      userId: early,
      role: "LEARNER",
      status: "CONFIRMED",
    },
  });
  await refund(paymentId, 8_000);
  expect(await plays(early, recordingId, extra.id)).toBe(false);
});
