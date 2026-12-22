/**
 * Who the recording-ready notice reaches, on real Postgres: exactly the live
 * seats the playback route lets play the recording, and each of them once.
 */
jest.mock("server-only", () => ({}));
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("../booking/harness-edges").markupEmailMock(),
);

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
  await prisma.refund.create({
    data: {
      paymentId: refunded.payment.id,
      amountPaise: refunded.payment.amountPaise,
      status: "PENDING",
      reason: "Database tier refund",
      paymentGateway: "RAZORPAY",
      refundId: `rfnd_dbtier_${refunded.payment.id}`,
    },
  });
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
