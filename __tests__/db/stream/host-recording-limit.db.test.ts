/**
 * How long a recording is kept when an organisation owns the plan, on real Postgres: its limit holds whoever paid for
 * the booking, for recordings made in the room and uploaded ones, and next to a sponsor's own limit the shorter wins.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).markupEmailMock(),
);
vi.mock("../../../lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/storage/r2-client")>(
    "../../../lib/storage/r2-client",
  )),
  isR2Configured: () => false,
}));
vi.mock("../../../lib/stream/recording-stream-delete", () => ({
  deleteStreamRecordingCopy: async () => ({ success: true }),
}));

import { handleRecordingReady } from "../../../lib/stream/recording-handlers";
import {
  expireRecordings,
  recordingRetentionLabels,
} from "../../../lib/stream/recording-retention";
import { openRecordingUpload } from "../../../lib/stream/recording-upload";
import prisma from "../../../lib/prisma";
import { seedHost, seedLearner, seedOneToOne } from "../booking/harness";
import { seedClassUnderWay } from "../booking/harness-class-series";
import { seedScheduledFreeTrial } from "../booking/harness-host";
import { seedWebinar } from "../booking/harness-seats";
import { HOUR, pastHour, seedConsultationRoom } from "./harness-rooms";

const DAY = 24 * HOUR;
const LIMIT = 30;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

const org = async (streamRecordingRetentionDays: number | null) =>
  (
    await prisma.organization.create({
      data: {
        name: "Org",
        slug: `org-${randomUUID()}`,
        status: "ACTIVE",
        streamRecordingRetentionDays,
      },
      select: { id: true },
    })
  ).id;

interface Session {
  occurrenceId: string;
  /** Hands the session's plan to an organisation. */
  ownedBy: (organizationId: string) => Promise<unknown>;
}

const firstOf = async (appointmentId: string) =>
  (
    await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId },
      orderBy: { ordinal: "asc" },
      select: { id: true },
    })
  ).id;
const oneToOne = async (kind: "consultation" | "mentorship") => {
  const booking = await seedOneToOne(
    kind,
    await seedHost(),
    await seedLearner(),
    pastHour(LIMIT * 24),
    { status: "APPROVED", isTentative: false },
  );
  return { ...booking, occurrenceId: await firstOf(booking.appointmentId) };
};
const ownClass = (classId: string) => async (organizationId: string) => {
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: classId },
  });
  await prisma.classPlan.update({
    where: { id: classPlanId },
    data: { organizationId },
  });
};

/** A private booking of every kind: nobody's organisation is on it. Each runs on, or ended too lately for our own schedule. */
const SESSIONS = {
  async "a consultation"(): Promise<Session> {
    const { planId, occurrenceId } = await oneToOne("consultation");
    return {
      occurrenceId,
      ownedBy: (organizationId) =>
        prisma.consultationPlan.update({
          where: { id: planId },
          data: { organizationId },
        }),
    };
  },
  async "a mentorship that still runs"(): Promise<Session> {
    const { planId, occurrenceId } = await oneToOne("mentorship");
    return {
      occurrenceId,
      ownedBy: (organizationId) =>
        prisma.mentorshipPlan.update({
          where: { id: planId },
          data: { organizationId },
        }),
    };
  },
  async "a trial"(): Promise<Session> {
    const { trial } = await seedScheduledFreeTrial("Trial plan");
    const appointment = await prisma.appointment.findFirstOrThrow({
      where: { trial: { id: trial.id } },
      select: { id: true, trial: { select: { mentorshipPlanId: true } } },
    });
    return {
      occurrenceId: await firstOf(appointment.id),
      ownedBy: (organizationId) =>
        prisma.mentorshipPlan.update({
          where: { id: appointment.trial!.mentorshipPlanId },
          data: { organizationId },
        }),
    };
  },
  async "a webinar"(): Promise<Session> {
    const { planId, appointmentId } = await seedWebinar();
    return {
      occurrenceId: await firstOf(appointmentId),
      ownedBy: (organizationId) =>
        prisma.webinarPlan.update({
          where: { id: planId },
          data: { organizationId },
        }),
    };
  },
  async "a class with sessions ahead"(): Promise<Session> {
    const cls = await seedClassUnderWay(await seedHost(), {
      price: 10_000,
      sessions: 3,
      delivered: 1,
    });
    return {
      occurrenceId: cls.occurrenceIds[0],
      ownedBy: ownClass(cls.classId),
    };
  },
  async "an extra session of a class"(): Promise<Session> {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, {
      price: 10_000,
      sessions: 3,
      delivered: 1,
    });
    const extra = await prisma.appointment.create({
      data: {
        appointmentType: "EXTRA_SESSION",
        extraOfAppointmentId: cls.appointmentId,
        occurrences: {
          create: {
            ordinal: 1,
            ...pastHour(LIMIT * 24),
            isTentative: false,
            expertProfileId: host.expertProfileId,
          },
        },
      },
    });
    return {
      occurrenceId: await firstOf(extra.id),
      ownedBy: ownClass(cls.classId),
    };
  },
} as const;
type Kind = keyof typeof SESSIONS;

/** A recording of the session in our library, made `age` days ago; `tag` is the booking's organisation. */
async function recorded(
  occurrenceId: string,
  age: number,
  tag: string | null = null,
) {
  const meeting = await prisma.meeting.upsert({
    where: { appointmentOccurrenceId: occurrenceId },
    update: {},
    create: {
      appointmentOccurrenceId: occurrenceId,
      streamCallId: `occurrence-${occurrenceId}`,
    },
  });
  const { id } = await prisma.recording.create({
    data: {
      title: "Session",
      durationInMinutes: 60,
      recordedAt: daysAgo(age),
      status: "AVAILABLE",
      storageType: "PLATFORM",
      storagePath: `recordings/${randomUUID()}.mp4`,
      meetingId: meeting.id,
      organizationId: tag,
    },
  });
  return id;
}
const statusOf = async (id: string) => {
  const { status, removalReason } = await prisma.recording.findUniqueOrThrow({
    where: { id },
  });
  return removalReason ? `${status} ${removalReason}` : status;
};
/** The day shown as its last, and what the daily job then does with it. */
async function kept(id: string) {
  const label = (await recordingRetentionLabels([id])).get(id);
  await expireRecordings();
  return {
    until: label?.kind === "DATE" ? label.until : null,
    status: await statusOf(id),
  };
}

beforeEach(async () => {
  await prisma.recording.deleteMany();
  await prisma.systemJobExecution.deleteMany();
});

describe.each(Object.keys(SESSIONS) as Kind[])(
  "%s booked privately on a host's plan, whose limit is 30 days",
  (kind) => {
    it("is kept 30 days from the recording, and the host's log says it was deleted", async () => {
      const session = await SESSIONS[kind]();
      const host = await org(LIMIT);
      await session.ownedBy(host);
      const old = await recorded(session.occurrenceId, LIMIT + 1);
      const fresh = await recorded(session.occurrenceId, LIMIT - 1);
      const { recordedAt } = await prisma.recording.findUniqueOrThrow({
        where: { id: fresh },
      });
      expect((await recordingRetentionLabels([fresh])).get(fresh)).toEqual({
        kind: "DATE",
        until: new Date(recordedAt.getTime() + LIMIT * DAY),
      });
      expect((await kept(old)).status).toBe("EXPIRED RETENTION");
      expect(await statusOf(fresh)).toBe("AVAILABLE");
      expect(
        await prisma.orgAuditLog.count({ where: { organizationId: host } }),
      ).toBe(1);
    });
  },
);

describe("a sponsor pays for a session on a host's plan", () => {
  it.each([
    ["the host's is shorter", LIMIT, 60, LIMIT],
    ["the sponsor's is shorter", 60, LIMIT, LIMIT],
    ["only the host has one", LIMIT, null, LIMIT],
    ["only the sponsor has one", null, LIMIT, LIMIT],
  ])("%s: the recording is kept 30 days", async (_, host, sponsor, days) => {
    const session = await SESSIONS["a consultation"]();
    await session.ownedBy(await org(host));
    const id = await recorded(
      session.occurrenceId,
      days + 1,
      await org(sponsor),
    );
    expect((await kept(id)).status).toBe("EXPIRED RETENTION");
  });
  it("neither has one: our own schedule holds", async () => {
    const session = await SESSIONS["a consultation"]();
    await session.ownedBy(await org(null));
    const id = await recorded(session.occurrenceId, LIMIT + 1, await org(null));
    expect((await kept(id)).status).toBe("AVAILABLE");
  });
});

it("one made in the room is kept by the host's limit, and stays the learner's: it carries no organisation", async () => {
  const room = await seedConsultationRoom(3);
  await prisma.consultationPlan.update({
    where: { id: room.planId },
    data: { organizationId: await org(7), recordingEnabled: true },
  });
  await prisma.recordingConsent.create({
    data: {
      meetingId: room.meetingId,
      userId: room.learnerId,
      decision: "GRANTED",
      decidedAt: new Date(),
      noticeVersion: 2,
    },
  });
  await handleRecordingReady({
    type: "call.recording_ready",
    call_cid: `default:${room.streamCallId}`,
    created_at: room.endsAt.toISOString(),
    call_recording: {
      filename: `rec-${randomUUID()}.mp4`,
      url: "https://stream.invalid/rec.mp4",
      start_time: room.startsAt.toISOString(),
      end_time: room.endsAt.toISOString(),
    },
  });
  const row = await prisma.recording.findFirstOrThrow({
    where: { meetingId: room.meetingId },
  });
  expect(row.organizationId).toBeNull();
  expect((await recordingRetentionLabels([row.id])).get(row.id)).toEqual({
    kind: "DATE",
    until: new Date(room.startsAt.getTime() + 7 * DAY),
  });
});

it("a file can no longer be added once the host's limit has passed", async () => {
  const room = await seedConsultationRoom(8 * 24);
  await prisma.consultationPlan.update({
    where: { id: room.planId },
    data: { organizationId: await org(7), recordingEnabled: true },
  });
  await prisma.recordingConsent.create({
    data: {
      meetingId: room.meetingId,
      userId: room.learnerId,
      decision: "GRANTED",
      decidedAt: new Date(),
      noticeVersion: 2,
    },
  });
  expect(
    await openRecordingUpload(
      {
        occurrenceId: room.occurrenceId,
        originalName: "session.mp4",
        sizeBytes: 1_000,
        attested: false,
        contentFingerprint: "0123456789abcdef".repeat(4),
      },
      room.hostId,
      new Date(),
    ),
  ).toMatchObject({ code: "RECORDING_RETENTION_PASSED" });
});
