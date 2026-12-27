// @vitest-environment node
/** An extra session's room behaves as its class's or mentorship's: join, stage, reopen and the host-live bell. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const db = vi.hoisted(() => ({
  seatFind: vi.fn(),
  meetingFind: vi.fn(),
  collaboratorFind: vi.fn(),
  occurrenceFind: vi.fn(),
  claim: vi.fn(),
  outbox: vi.fn(),
}));
const call = vi.hoisted(() => ({
  queryMembers: vi.fn(async () => ({ members: [] })),
  updateCallMembers: vi.fn(async () => ({})),
  updateUserPermissions: vi.fn(async () => ({})),
  getOrCreate: vi.fn(async () => ({})),
  sendCallEvent: vi.fn(async () => ({})),
}));
const guard = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => {
  const tx = {
    idempotencyRecord: { createMany: db.claim },
    appointmentOccurrence: { findUnique: db.occurrenceFind },
    notificationOutbox: { createManyAndReturn: db.outbox },
  };
  return {
    __esModule: true,
    default: {
      $transaction: (run: (client: typeof tx) => unknown) => run(tx),
      appointmentParticipant: { findFirst: db.seatFind },
      meeting: {
        findUnique: db.meetingFind,
        updateMany: async () => ({ count: 1 }),
      },
      expertProfile: { findUnique: async () => ({ id: "cohost-profile" }) },
      collaborator: {
        findFirst: db.collaboratorFind,
        findMany: async () => [],
      },
    },
  };
});
vi.mock("@/lib/stream-client", () => ({
  isStreamConfigured: () => true,
  withStreamCircuitBreaker: <T>(op: () => Promise<T>) => op(),
  streamHttpStatus: () => null,
  streamErrorCode: () => null,
  StreamUnavailableError: class extends Error {},
  getStreamVideoClient: () => ({ video: { call: () => call } }),
  getStreamChatClient: () => ({ upsertUser: async () => ({}) }),
}));
vi.mock("@/lib/meetings/route-guard", async () => {
  const { z } = await import("zod");
  return { guardMeetingRoute: guard, meetingIdParamSchema: z.string() };
});
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  meetingControlLimiter: {},
  meetingJoinLimiter: {},
  meetingStageLimiter: {},
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: { id: "cohost-1" } } }),
}));
vi.mock("@/lib/meetings/access", () => ({
  hasStreamConsent: async () => true,
}));
vi.mock("@/lib/enterprise/membership-guards", () => ({
  mayHostSession: async () => true,
}));
vi.mock("@/lib/meetings/call-provisioning", () => ({
  STREAM_SERVER_TRUSTED: Symbol("trusted"),
  readSlotForCaller: async () => ({}),
  buildRoomCallPlan: async () => ({ data: { created_by_id: "system-video" } }),
  roomGrantOf: () => ({}),
}));
vi.mock("@/actions/stream/chat/user.action", () => ({
  upsertUsersToStream: async () => ({ droppedIds: [] }),
}));
vi.mock("@/lib/stream/access-revocation", () => ({
  fenceSeatGrants: async () => ({ verified: true, lost: [] }),
  fenceCollaboratorGrant: async () => ({ verified: true, lost: false }),
  fenceRoomGrant: async () => undefined,
}));
/** Its rules run on real rows in `class-room-lock.db.test.ts`; here only that the stage asks it. */
const voice = vi.hoisted(() => ({
  claimClassVoice: vi.fn(async () => ({
    claimedAt: Date.now(),
    streamCallId: "occurrence-1",
  })),
  confirmClassVoice: vi.fn(async () => true),
  heardByRole: async () => new Set<string>(),
  readRoomLock: async () => false,
}));
vi.mock("@/lib/meetings/class-voice", async () => ({
  ...(await vi.importActual<typeof import("@/lib/meetings/class-voice")>(
    "@/lib/meetings/class-voice",
  )),
  ...voice,
}));
vi.mock("@/lib/novu/policy", () => ({
  resolveRecipientBellPolicy: async (_workflow: string, ids: string[]) => ({
    allowedRecipients: ids,
  }),
}));

import { POST as join } from "@/app/api/meetings/[meetingId]/join/route";
import { GET as readLock } from "@/app/api/meetings/[meetingId]/lock/route";
import { POST as reopen } from "@/app/api/meetings/[meetingId]/reopen/route";
import {
  DELETE as lowerHand,
  POST as stage,
} from "@/app/api/meetings/[meetingId]/stage/route";
import { stageHostLiveBell } from "@/lib/meetings/host-live";

const classPlan = {
  id: "class-plan-1",
  title: "Algebra",
  maxParticipants: 12,
  expertProfileId: "expert-1",
  organizationId: null,
  expertProfile: { user: { name: "Hannah" } },
};
const classBooking = {
  id: "class-booking",
  appointmentType: "CLASS",
  class: { id: "class-1", status: "SCHEDULED", classPlan },
  mentorship: null,
};
const mentorshipBooking = {
  id: "mentorship-booking",
  appointmentType: "MENTORSHIP",
  class: null,
  mentorship: { status: "APPROVED", mentorshipPlan: classPlan },
};
/** An extra as access hands it on: its parent's class or mentorship in the place of its own. */
const extraOf = (parent: typeof classBooking | typeof mentorshipBooking) => ({
  id: "extra-1",
  appointmentType: "EXTRA_SESSION",
  class: parent.class,
  mentorship: parent.mentorship,
  extraOf: parent,
});

function admitted(
  role: "host" | "participant",
  appointment: unknown,
  extra: { collaboratorOf?: { id: string } } = {},
) {
  guard.mockResolvedValue({
    ok: true,
    userId: role === "host" ? "host-1" : "learner-1",
    meetingId: "meeting-1",
    access: {
      role,
      meetingId: "meeting-1",
      streamCallId: "occurrence-1",
      appointment,
      ...extra,
    },
  });
}

const post = (body?: unknown) =>
  new NextRequest("http://localhost/api/meetings/meeting-1", {
    method: "POST",
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const params = { params: Promise.resolve({ meetingId: "meeting-1" }) };

beforeEach(() => vi.clearAllMocks());

describe("joining an extra session", () => {
  const heldRole = () =>
    call.updateCallMembers.mock.calls as unknown as [
      { update_members: { user_id: string; role: string }[] },
    ][];

  it("admits a class learner as a viewer until brought on stage", async () => {
    admitted("participant", extraOf(classBooking));

    expect((await join(post(), params)).status).toBe(200);

    expect(heldRole()[0][0].update_members).toEqual([
      { user_id: "learner-1", role: "viewer" },
    ]);
    expect(call.updateUserPermissions).not.toHaveBeenCalled();
  });

  it("leaves a mentorship learner able to talk", async () => {
    admitted("participant", extraOf(mentorshipBooking));

    expect((await join(post(), params)).status).toBe(200);

    expect(heldRole()[0][0].update_members).toEqual([
      { user_id: "learner-1", role: "call_member" },
    ]);
  });
});

describe("the stage of an extra session", () => {
  const grant = () =>
    stage(post({ targetUserId: "learner-1", action: "grant" }), params);

  it("brings up a learner who holds a seat on the class", async () => {
    admitted("host", extraOf(classBooking));
    db.seatFind.mockResolvedValue({ id: "seat-1" });

    expect((await grant()).status).toBe(200);

    expect(db.seatFind.mock.calls[0][0].where.appointmentId).toBe(
      "class-booking",
    );
    expect(voice.claimClassVoice).toHaveBeenCalledWith({
      meetingId: "meeting-1",
      userId: "learner-1",
      seats: 12,
      byHost: true,
    });
    expect(voice.confirmClassVoice).toHaveBeenCalledOnce();
  });

  it("tells the room which rights a host took, so a refused screen is not read as a silence", async () => {
    admitted("host", extraOf(classBooking));
    db.seatFind.mockResolvedValue({ id: "seat-1" });
    const permissions = ["screenshare"];
    const body = { targetUserId: "learner-1", action: "revoke", permissions };

    expect((await stage(post(body), params)).status).toBe(200);

    expect(call.sendCallEvent).toHaveBeenCalledWith({
      user_id: "host-1",
      custom: { type: "familiarise.stage.changed", ...body },
    });
  });

  it.each([
    ["a learner", {}, false],
    ["support crew", { collaboratorOf: { id: "class-plan-1" } }, true],
  ])(
    "tells whoever reads the lock whether only a host brings them on: %s",
    async (_who, extra, needsHost) => {
      admitted("participant", extraOf(classBooking), extra);
      const response = await readLock(post(), params);
      expect(await response.json()).toEqual({ locked: false, needsHost });
    },
  );

  it("is not used for a mentorship's", async () => {
    admitted("host", extraOf(mentorshipBooking));

    expect((await grant()).status).toBe(400);
  });
});

describe("an attendee lowering their hand", () => {
  const lower = () => lowerHand(post(), params);

  it("tells the room about the caller only, and changes no right", async () => {
    admitted("participant", extraOf(classBooking));

    expect((await lower()).status).toBe(200);

    expect(call.sendCallEvent).toHaveBeenCalledWith({
      user_id: "learner-1",
      custom: {
        type: "familiarise.stage.changed",
        targetUserId: "learner-1",
        action: "lower",
      },
    });
    expect(call.updateUserPermissions).not.toHaveBeenCalled();
  });

  it("says so when the host could not be told, and is refused outside a group room", async () => {
    admitted("participant", extraOf(classBooking));
    call.sendCallEvent.mockRejectedValueOnce(new Error("down"));
    expect((await lower()).status).toBe(503);

    admitted("participant", extraOf(mentorshipBooking));
    expect((await lower()).status).toBe(400);
  });
});

describe("reopening a class's extra session", () => {
  const ended = (classStatus: string) => ({
    id: "meeting-1",
    streamCallId: "occurrence-1",
    endedAt: new Date(),
    endedReason: "CALL_ENDED",
    extendedSeconds: 0,
    extensionsUsed: 0,
    occurrence: {
      id: "occ-1",
      startsAt: new Date(Date.now() - 10 * 60_000),
      endsAt: new Date(Date.now() + 50 * 60_000),
      completionStatus: "SCHEDULED",
      deletedAt: null,
      expertProfileId: "expert-1",
      appointment: {
        deletedAt: null,
        class: null,
        mentorship: null,
        consultation: null,
        webinar: null,
        trial: null,
        extraOf: {
          mentorship: null,
          class: { status: classStatus, classPlan },
        },
      },
    },
  });

  beforeEach(() => {
    db.collaboratorFind.mockImplementation(
      async ({ where }: { where: { classPlanId?: string } }) =>
        where.classPlanId === "class-plan-1" ? { role: "CO_HOST" } : null,
    );
  });

  it("is open to the class's co-host", async () => {
    db.meetingFind.mockResolvedValue(ended("SCHEDULED"));

    expect((await reopen(post(), params)).status).toBe(200);
  });

  it("is closed once the class is cancelled", async () => {
    db.meetingFind.mockResolvedValue(ended("CANCELLED"));

    expect((await reopen(post(), params)).status).toBe(409);
  });
});

it("rings the class's seats when a class extra goes live, and opens the class", async () => {
  db.claim.mockResolvedValue({ count: 1 });
  db.outbox.mockImplementation(async ({ data }: { data: object[] }) =>
    data.map((row, i) => ({ id: `row-${i}`, ...row })),
  );
  db.occurrenceFind.mockResolvedValue({
    endsAt: new Date("2026-12-24T11:00:00Z"),
    appointment: {
      id: "extra-1",
      organizationId: null,
      appointmentType: "EXTRA_SESSION",
      participants: [],
      extraOf: {
        id: "class-booking",
        organizationId: null,
        appointmentType: "CLASS",
        participants: [{ userId: "learner-1", organizationId: "org-1" }],
        class: { classPlan },
      },
    },
  });

  await stageHostLiveBell("occ-1");

  const [page] = db.outbox.mock.calls[0][0].data;
  expect(page.recipients).toEqual(["learner-1"]);
  expect(page.payload).toMatchObject({
    planTitle: "Algebra",
    expertName: "Hannah",
    dashboardUrl: expect.stringContaining("class-booking"),
  });
  expect(JSON.stringify(page)).toContain("org-1");
});
