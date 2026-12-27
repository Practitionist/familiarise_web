/**
 * Changes staff and admins make outside a `withOpsAction` door, through their real routes on real
 * Postgres: each leaves one row naming who made it, in the change's own transaction; a refused or
 * failed one leaves none, and an owner's own change leaves none. No row holds what a person wrote.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

import * as announcement from "../../../app/api/announcements/[id]/route";
import { POST as createAnnouncement } from "../../../app/api/announcements/route";
import * as classRoute from "../../../app/api/bookings/classes/[classId]/route";
import { PATCH as pinClassRecording } from "../../../app/api/bookings/classes/[classId]/recording-source/route";
import { POST as remind } from "../../../app/api/bookings/consultations/[consultationId]/remind/route";
import * as webinarRoute from "../../../app/api/bookings/webinars/[webinarId]/route";
import { PATCH as pinWebinarRecording } from "../../../app/api/bookings/webinars/[webinarId]/recording-source/route";
import { PATCH as setFeedback } from "../../../app/api/staff/feedbacks/[feedbackId]/route";
import { POST as feedbackBatch } from "../../../app/api/staff/feedbacks/batch/route";
import { POST as createChannel } from "../../../app/api/stream/channels/create/route";
import * as recordingRoute from "../../../app/api/stream/recordings/[recordingId]/route";
import { PATCH as updateTrial } from "../../../app/api/trials/[trialId]/route";
import { POST as bookTrial } from "../../../app/api/trials/route";
import { DELETE as removeReply } from "../../../app/api/user/reviews/[id]/reply/route";
import { addMemberToChannel } from "../../../actions/stream/chat/member.action";
import { newId } from "../../../lib/ids/new-id";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "../booking/harness";
import { publishEveryHour, seedBuyer } from "../booking/harness-host";
import { seedWebinar } from "../booking/harness-seats";
import { signInAs } from "../harness-operator";
import { signedIn } from "../harness-signed-in";
import { seedUser } from "../seed";

vi.mock("server-only", () => ({}));
vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);
vi.mock("../../../lib/rate-limit", async () => ({
  ...(await (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).rateLimitMock()),
  trialRequestRefusal: async () => null,
  spendTrialRequest: async () => undefined,
}));
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).noFlushMock(),
);
const mockRemind = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/booking/remind-payment", () => ({
  remindPaymentResponse: mockRemind,
}));
const mockChannel = vi.hoisted(() => ({
  create: vi.fn(async () => ({})),
  addMembers: vi.fn(async () => ({})),
  assignRoles: vi.fn(async () => ({})),
  query: vi.fn(async () => ({ channel: { created_by: { id: "someone" } } })),
}));
vi.mock("../../../lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/stream-client")>(
    "../../../lib/stream-client",
  )),
  getStreamChatClient: () => ({ channel: () => mockChannel }),
}));
vi.mock("../../../actions/stream/chat/user.action", () => ({
  upsertUserToStream: vi.fn(async () => ({})),
  upsertUsersToStream: vi.fn(async () => ({ droppedIds: [] })),
}));

const PRIVATE = "What the person wrote";

const req = (method: string, body: object = {}) =>
  new NextRequest("http://localhost/x", {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const at = <K extends string>(key: K, id: string) => ({
  params: Promise.resolve({ [key]: id } as Record<K, string>),
});

const rowsOn = (targetId: string) =>
  prisma.opsActionLog.findMany({
    where: { targetId },
    orderBy: { createdAt: "asc" },
    select: {
      actorUserId: true,
      actorRole: true,
      action: true,
      targetKind: true,
      reason: true,
      before: true,
      after: true,
    },
  });
const countRows = () => prisma.opsActionLog.count();

const signInOwner = (host: { userId: string; expertProfileId: string }) => {
  signedIn.current = {
    id: host.userId,
    role: "USER",
    expertProfileId: host.expertProfileId,
  };
};

/** An operator whose log row cannot be written: no such user exists for it to name. */
const signInUnloggable = (role: "STAFF" | "ADMIN") => {
  signedIn.current = { id: newId(), role };
};

let operatorId: string;
beforeEach(async () => {
  vi.clearAllMocks();
  operatorId = await signInAs("STAFF");
});

describe("feedback", () => {
  const seedFeedback = async (status: "PENDING" | "RESOLVED" = "PENDING") =>
    prisma.platformFeedback.create({
      data: {
        title: "Database tier feedback",
        description: PRIVATE,
        category: "GENERAL",
        status,
        userId: (await seedUser()).userId,
      },
    });
  const set = (id: string, status: string) =>
    setFeedback(req("PATCH", { status }), at("feedbackId", id));

  it("a status move names the operator and both statuses; a repeat or a bad one leaves nothing", async () => {
    const { id } = await seedFeedback();
    expect((await set(id, "RESOLVED")).status).toBe(200);
    expect((await set(id, "RESOLVED")).status).toBe(200);
    expect((await set(id, "NO_SUCH_STATUS")).status).toBe(400);
    expect((await set(newId(), "RESOLVED")).status).toBe(404);

    expect(await rowsOn(id)).toEqual([
      {
        actorUserId: operatorId,
        actorRole: "STAFF",
        action: "feedback.status",
        targetKind: "PlatformFeedback",
        reason: "No reason given",
        before: { status: "PENDING" },
        after: { status: "RESOLVED" },
      },
    ]);
  });

  it("a batch leaves a row for each one it moved and none for one it did not", async () => {
    const [moved, done] = [
      await seedFeedback(),
      await seedFeedback("RESOLVED"),
    ];
    const res = await feedbackBatch(
      req("POST", { ids: [moved.id, done.id], status: "ACKNOWLEDGED" }),
    );
    expect(res.status).toBe(200);
    expect(await rowsOn(moved.id)).toHaveLength(1);
    expect(await rowsOn(done.id)).toEqual([]);
  });

  it("does not move when its row cannot be written", async () => {
    const { id } = await seedFeedback();
    signInUnloggable("STAFF");
    expect((await set(id, "RESOLVED")).status).toBe(500);
    expect(
      await prisma.platformFeedback.findUniqueOrThrow({ where: { id } }),
    ).toMatchObject({ status: "PENDING" });
  });
});

describe("announcements", () => {
  const create = (body: object) => createAnnouncement(req("POST", body));
  const edit = (id: string, body: object) =>
    announcement.PATCH(req("PATCH", body), at("id", id));
  const remove = (id: string) =>
    announcement.DELETE(req("DELETE"), at("id", id));

  it("creating, editing and deleting one each leave a row; refused ones leave none", async () => {
    operatorId = await signInAs("ADMIN");
    const before = await countRows();
    const created = await create({
      title: "Planned work",
      content: PRIVATE,
      startDate: "2027-02-01T00:00:00.000Z",
    });
    const { data } = (await created.json()) as { data: { id: string } };

    expect((await edit(data.id, { isActive: false })).status).toBe(200);
    expect(
      (await edit(data.id, { endDate: "2027-01-01T00:00:00.000Z" })).status,
    ).toBe(400);
    expect((await edit(newId(), { isActive: false })).status).toBe(404);
    expect((await remove(newId())).status).toBe(404);
    await signInAs("STAFF");
    expect((await remove(data.id)).status).toBe(403);
    expect((await create({ title: "No", content: "No" })).status).toBe(403);
    signedIn.current = { id: operatorId, role: "ADMIN" };
    expect((await remove(data.id)).status).toBe(200);

    const state = {
      title: "Planned work",
      isActive: true,
      startDate: "2027-02-01T00:00:00.000Z",
      endDate: null,
    };
    const off = { ...state, isActive: false };
    const by = { actorUserId: operatorId, targetKind: "Announcement" };
    const rows = await rowsOn(data.id);
    expect(rows).toMatchObject([
      {
        ...by,
        action: "announcement.create",
        after: { ...state, postedToInboxes: false },
      },
      {
        ...by,
        action: "announcement.update",
        before: state,
        after: { ...off, fields: ["isActive"] },
      },
      { ...by, action: "announcement.delete", before: off },
    ]);
    expect(JSON.stringify(rows)).not.toContain(PRIVATE);
    expect(await countRows()).toBe(before + 3);
  });

  it("is not deleted when the row cannot be written", async () => {
    const { userId } = await seedUser("ADMIN");
    const kept = await prisma.announcement.create({
      data: { title: "Kept", content: "Kept", createdBy: userId },
    });
    signInUnloggable("ADMIN");
    expect((await remove(kept.id)).status).toBe(500);
    expect(await prisma.announcement.count({ where: { id: kept.id } })).toBe(1);
  });
});

/** Two batches of one class plan: `held` has met, `next` has not started. */
async function seedClassBatches() {
  const host = await seedHost();
  const plan = await prisma.classPlan.create({
    data: {
      title: "Database tier class",
      pricePaise: BigInt(50_000),
      totalSessions: 1,
      expertProfileId: host.expertProfileId,
    },
  });
  const batch = async (startsAt: Date) => {
    const { id } = await prisma.class.create({
      data: { classPlanId: plan.id },
    });
    const appointment = await prisma.appointment.create({
      data: { appointmentType: "CLASS", classId: id },
    });
    await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: appointment.id,
        ordinal: 1,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        isTentative: true,
        expertProfileId: host.expertProfileId,
      },
    });
    return { id, appointmentId: appointment.id };
  };
  return {
    host,
    planId: plan.id,
    held: await batch(futureAt(-9, 9)),
    next: await batch(futureAt(9, 9)),
  };
}

describe("classes and webinars", () => {
  it("an operator's edit names the fields and the new dates, never the notes; the owner's leaves none", async () => {
    const { host, next } = await seedClassBatches();
    const put = (body: object) =>
      classRoute.PUT(req("PUT", body), at("classId", next.id));
    const dates = {
      schedulingPeriodStartsAt: "2027-02-01T00:00:00.000Z",
      schedulingPeriodEndsAt: "2027-03-01T00:00:00.000Z",
    };

    expect((await put({ ...dates, feedbackSummary: PRIVATE })).status).toBe(
      200,
    );
    expect((await put({ status: "CANCELLED" })).status).toBe(409);
    signInOwner(host);
    expect((await put({ feedbackSummary: "Mine" })).status).toBe(200);

    const rows = await rowsOn(next.id);
    expect(rows).toMatchObject([
      { actorUserId: operatorId, action: "class.update", after: dates },
    ]);
    expect(rows[0].after).toHaveProperty(
      "fields",
      expect.arrayContaining(["feedbackSummary", "schedulingPeriodStartsAt"]),
    );
    expect(JSON.stringify(rows)).not.toContain(PRIVATE);

    const webinar = await seedWebinar();
    signedIn.current = { id: operatorId, role: "STAFF" };
    const edited = await webinarRoute.PUT(
      req("PUT", { feedbackSummary: PRIVATE }),
      at("webinarId", webinar.webinarId),
    );
    expect(edited.status).toBe(200);
    expect(await rowsOn(webinar.webinarId)).toMatchObject([
      { action: "webinar.update", after: { fields: ["feedbackSummary"] } },
    ]);
    expect(
      (await classRoute.PUT(req("PUT", {}), at("classId", newId()))).status,
    ).toBe(404);
  });

  it("an operator's delete leaves a row; one refused because it was booked leaves none", async () => {
    const { planId, next, held } = await seedClassBatches();
    const learner = await seedLearner();
    await prisma.appointmentParticipant.create({
      data: {
        appointmentId: held.appointmentId,
        userId: learner.userId,
        role: "LEARNER",
        status: "CONFIRMED",
      },
    });
    const remove = (id: string) =>
      classRoute.DELETE(req("DELETE"), at("classId", id));

    expect((await remove(held.id)).status).toBe(409);
    expect(await rowsOn(held.id)).toEqual([]);

    signInUnloggable("STAFF");
    expect((await remove(next.id)).status).toBe(500);
    expect(await prisma.class.count({ where: { id: next.id } })).toBe(1);

    signedIn.current = { id: operatorId, role: "STAFF" };
    expect((await remove(next.id)).status).toBe(200);
    expect(await rowsOn(next.id)).toMatchObject([
      { actorUserId: operatorId, action: "class.delete", before: { planId } },
    ]);

    const webinar = await prisma.webinar.create({
      data: { webinarPlanId: (await seedWebinar()).planId },
    });
    await prisma.appointment.create({
      data: { appointmentType: "WEBINAR", webinarId: webinar.id },
    });
    expect(
      (await webinarRoute.DELETE(req("DELETE"), at("webinarId", webinar.id)))
        .status,
    ).toBe(200);
    expect(await rowsOn(webinar.id)).toMatchObject([
      { actorUserId: operatorId, action: "webinar.delete" },
    ]);
  });

  it("pinning another run's recordings names both sources; a refused or an owner's pin leaves none", async () => {
    const { host, held, next } = await seedClassBatches();
    const pin = (sourceId: string | null) =>
      pinClassRecording(req("PATCH", { sourceId }), at("classId", next.id));

    expect((await pin(held.id)).status).toBe(200);
    expect((await pin(next.id)).status).toBeGreaterThanOrEqual(400);
    expect((await pin(null)).status).toBe(200);
    signInOwner(host);
    expect((await pin(held.id)).status).toBe(200);

    const by = { actorUserId: operatorId, action: "recording-source.set" };
    expect(await rowsOn(next.id)).toMatchObject([
      { ...by, before: { sourceId: null }, after: { sourceId: held.id } },
      { ...by, before: { sourceId: held.id }, after: { sourceId: null } },
    ]);

    const webinar = await seedWebinar();
    signedIn.current = { id: operatorId, role: "STAFF" };
    const cleared = await pinWebinarRecording(
      req("PATCH", { sourceId: null }),
      at("webinarId", webinar.webinarId),
    );
    expect(cleared.status).toBe(200);
    expect(await rowsOn(webinar.webinarId)).toMatchObject([
      { ...by, targetKind: "Webinar" },
    ]);
  });
});

describe("recordings", () => {
  async function seedRecording() {
    const webinar = await seedWebinar();
    const session = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: webinar.appointmentId },
    });
    const meeting = await prisma.meeting.create({
      data: {
        streamCallId: `call-${session.id}`,
        appointmentOccurrenceId: session.id,
      },
    });
    return prisma.recording.create({
      data: {
        title: "Session recording",
        durationInMinutes: 60,
        recordedAt: new Date(),
        meetingId: meeting.id,
        status: "AVAILABLE",
        storageType: "PLATFORM",
        storagePath: `recordings/${session.id}.mp4`,
      },
    });
  }
  const rename = (id: string, title: string) =>
    recordingRoute.PATCH(req("PATCH", { title }), at("recordingId", id));
  const remove = (id: string) =>
    recordingRoute.DELETE(req("DELETE"), at("recordingId", id));

  it("an admin's rename and delete each leave a row; refused and repeated ones leave none", async () => {
    const { id } = await seedRecording();
    expect((await rename(id, "By staff")).status).toBe(403);
    expect((await remove(id)).status).toBe(403);

    operatorId = await signInAs("ADMIN");
    expect((await rename(id, PRIVATE)).status).toBe(200);
    expect((await remove(id)).status).toBe(200);
    expect((await remove(id)).status).toBe(410);

    const by = { actorUserId: operatorId, targetKind: "Recording" };
    expect(await rowsOn(id)).toMatchObject([
      { ...by, action: "recording.rename", after: { fields: ["title"] } },
      {
        ...by,
        action: "recording.delete",
        before: { status: "AVAILABLE" },
        after: { status: "EXPIRED" },
      },
    ]);
  });
});

describe("trials", () => {
  it("booking one for a learner and editing its notes leave a row each; a refused booking leaves none", async () => {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Free trial plan",
        pricePaise: BigInt(400_000),
        expertProfileId: host.expertProfileId,
        sessionsPerWeek: 1,
        durationInMonths: 1,
        sessionDurationInHours: 1,
        totalSessions: 4,
        trialEnabled: true,
        trialDurationMinutes: 30,
        trialPricePaise: BigInt(0),
      },
    });
    const buyer = await seedBuyer();
    const startsAt = futureAt(3, 10);
    const who = {
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: host.expertProfileId,
      mentorshipPlanId: plan.id,
    };
    const book = () =>
      bookTrial(
        req("POST", {
          ...who,
          notes: PRIVATE,
          slot: {
            startsAt: startsAt.toISOString(),
            endsAt: new Date(startsAt.getTime() + HOUR_MS / 2).toISOString(),
          },
        }),
      );

    const before = await countRows();
    const booked = await book();
    expect(booked.status).toBe(201);
    const { data } = (await booked.json()) as { data: { id: string } };
    expect((await book()).status).toBe(409);

    const patch = (body: object) =>
      updateTrial(req("PATCH", body), at("trialId", data.id));
    expect((await patch({ notes: PRIVATE })).status).toBe(200);
    expect((await patch({ status: "COMPLETED" })).status).toBe(403);
    signedIn.current = {
      id: host.userId,
      role: "USER",
      expertProfileId: host.expertProfileId,
    };
    expect((await patch({ notes: "The expert's own" })).status).toBe(200);

    const rows = await rowsOn(data.id);
    expect(rows).toMatchObject([
      {
        actorUserId: operatorId,
        action: "trial.book",
        after: { ...who, startsAt: startsAt.toISOString(), paid: false },
      },
      {
        actorUserId: operatorId,
        action: "trial.update",
        after: { fields: ["notes"] },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(PRIVATE);
    expect(await countRows()).toBe(before + 2);
  });
});

describe("a review's reply", () => {
  it("staff taking it down leaves a row; a repeat, or the expert's own removal, leaves none", async () => {
    const host = await seedHost();
    const reviewed = async (day: number) => {
      const learner = await seedLearner();
      const startsAt = futureAt(day, 9);
      const { appointmentId } = await seedOneToOne(
        "consultation",
        host,
        learner,
        { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
        { status: "COMPLETED", isTentative: false },
      );
      return prisma.expertReview.create({
        data: {
          rating: 5,
          expertProfileId: host.expertProfileId,
          learnerProfileId: learner.learnerProfileId,
          appointmentId,
          track: "ONE_TO_ONE",
          replyBody: PRIVATE,
          repliedAt: new Date(),
        },
      });
    };
    const remove = (id: string) => removeReply(req("DELETE"), at("id", id));
    const [taken, withdrawn] = [await reviewed(-3), await reviewed(-4)];

    expect((await remove(taken.id)).status).toBe(200);
    expect((await remove(taken.id)).status).toBe(200);
    signInOwner(host);
    expect((await remove(withdrawn.id)).status).toBe(200);

    expect(await rowsOn(taken.id)).toMatchObject([
      {
        actorUserId: operatorId,
        action: "moderation.review.remove-reply",
        targetKind: "ExpertReview",
        after: null,
      },
    ]);
    expect(await rowsOn(withdrawn.id)).toEqual([]);
  });
});

describe("changes made at a vendor", () => {
  const latest = () =>
    prisma.opsActionLog.findFirstOrThrow({
      where: { actorUserId: operatorId },
      orderBy: { createdAt: "desc" },
    });

  it("creating a chat channel leaves its row after the call, done or failed", async () => {
    const [createdById, other] = [newId(), newId()];
    const create = () =>
      createChannel(
        req("POST", {
          channelType: "team",
          channelName: PRIVATE,
          members: [createdById, other],
          createdById,
        }),
      );
    expect((await create()).status).toBe(200);
    const done = await latest();
    expect(done).toMatchObject({
      action: "chat.channel.create",
      targetKind: "StreamChannel",
      after: {
        status: "SUCCEEDED",
        createdById,
        memberIds: [createdById, other],
      },
    });
    expect(JSON.stringify(done)).not.toContain(PRIVATE);

    mockChannel.create.mockRejectedValueOnce(new Error("Stream is down"));
    expect((await create()).status).toBe(500);
    expect(await latest()).toMatchObject({
      action: "chat.channel.create",
      after: { status: "FAILED", code: "FAILED" },
    });
  });

  it("adding someone to a channel leaves a row for staff and none for its creator", async () => {
    const [channelId, userId] = [`custom-${newId()}`, newId()];
    await addMemberToChannel(channelId, userId);
    expect(await rowsOn(channelId)).toMatchObject([
      {
        actorUserId: operatorId,
        action: "chat.member.add",
        after: { userId, status: "SUCCEEDED" },
      },
    ]);

    const creator = await seedUser();
    signedIn.current = { id: creator.userId, role: "USER" };
    mockChannel.query.mockResolvedValueOnce({
      channel: { created_by: { id: creator.userId } },
    });
    await addMemberToChannel(channelId, newId());
    expect(await rowsOn(channelId)).toHaveLength(1);
  });

  it("a payment reminder leaves a row once it is sent, and none when it is refused", async () => {
    const id = newId();
    const send = () => remind(req("POST"), at("consultationId", id));
    mockRemind.mockResolvedValueOnce(
      NextResponse.json({ code: "REMIND_RATE_LIMITED" }, { status: 429 }),
    );
    expect((await send()).status).toBe(429);
    expect(await rowsOn(id)).toEqual([]);

    mockRemind.mockResolvedValue(NextResponse.json({ nextAllowedAt: "x" }));
    expect((await send()).status).toBe(200);
    expect(await rowsOn(id)).toMatchObject([
      { actorUserId: operatorId, action: "booking.payment-reminder" },
    ]);
    signInOwner(await seedHost());
    await send();
    expect(await rowsOn(id)).toHaveLength(1);
  });
});
