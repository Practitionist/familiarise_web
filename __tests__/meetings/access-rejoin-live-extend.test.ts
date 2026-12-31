/**
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockGetSession = vi.hoisted(() => vi.fn());
const mockCheckConsent = vi.hoisted(() => vi.fn());
const mockUpsertUsersToStream = vi.hoisted(() => vi.fn());
const mockGetOrCreate = vi.hoisted(() => vi.fn());
const mockUpdateCallMembers = vi.hoisted(() => vi.fn());
const mockUpdateUserPermissions = vi.hoisted(() => vi.fn());
const mockEnd = vi.hoisted(() => vi.fn());
const mockGoLive = vi.hoisted(() => vi.fn());
const mockCallGet = vi.hoisted(() => vi.fn());
const mockCallUpdate = vi.hoisted(() => vi.fn());

const mockMeetingFindUnique = vi.hoisted(() => vi.fn());
const mockMeetingUpdateMany = vi.hoisted(() => vi.fn());
const mockPresenceFindFirst = vi.hoisted(() => vi.fn());
const mockPresenceCreate = vi.hoisted(() => vi.fn());
const mockParticipantFindFirst = vi.hoisted(() => vi.fn());
const mockParticipantUpdateMany = vi.hoisted(() => vi.fn());
const mockOccurrenceFindFirst = vi.hoisted(() => vi.fn());
const mockUserFindUnique = vi.hoisted(() => vi.fn());

let sequence: string[] = vi.hoisted(() => []);

vi.mock("../../lib/auth", () => ({
  auth: { api: { getSession: (...a: unknown[]) => mockGetSession(...a) } },
}));

vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
}));

vi.mock("../../lib/compliance/dpdp", () => ({
  checkConsent: (...a: unknown[]) => mockCheckConsent(...a),
}));

vi.mock("../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: (...a: unknown[]) => {
    sequence.push("upsertUsersToStream");
    return mockUpsertUsersToStream(...a);
  },
}));

vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: vi.fn(() => true),
  streamHttpStatus: (e: { status?: number }) => e?.status ?? null,
  streamErrorCode: (e: { code?: number }) => e?.code ?? null,
  StreamUnavailableError: class StreamUnavailableError extends Error {
    constructor() {
      super("Stream is unavailable");
      this.name = "StreamUnavailableError";
    }
  },
  withStreamCircuitBreaker: (fn: () => unknown) => fn(),
  getStreamVideoClient: vi.fn(function () {
    return {
      video: {
        call: () => ({
          getOrCreate: (...a: unknown[]) => {
            sequence.push("getOrCreate");
            return mockGetOrCreate(...a);
          },
          updateCallMembers: (...a: unknown[]) => {
            sequence.push("updateCallMembers");
            return mockUpdateCallMembers(...a);
          },
          queryMembers: async () => ({ members: [] }),
          updateUserPermissions: (...a: unknown[]) =>
            mockUpdateUserPermissions(...a),
          end: (...a: unknown[]) => mockEnd(...a),
          goLive: (...a: unknown[]) => mockGoLive(...a),
          get: (...a: unknown[]) => mockCallGet(...a),
          update: (...a: unknown[]) => mockCallUpdate(...a),
        }),
      },
    };
  }),
}));

// The seat fence has its own suite; here every grant re-checks as still admitted.
vi.mock("../../lib/stream/access-revocation", () => ({
  fenceSeatGrants: vi.fn(async function () {
    return { verified: true, lost: [] };
  }),
  fenceCollaboratorGrant: vi.fn(async () => ({ verified: true, lost: false })),
  restoreTeamPlaces: vi.fn(),
}));
const mockDisputeFindFirst = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]): Promise<{ id: string } | null> => null),
);
vi.mock("../../lib/prisma", () => {
  const client: Record<string, unknown> = {
    dispute: { findFirst: (...a: unknown[]) => mockDisputeFindFirst(...a) },
    consentArtifact: { findFirst: vi.fn() },
    platformVideoConfig: { findUnique: vi.fn().mockResolvedValue(null) },
    meeting: {
      findUnique: (...a: unknown[]) => mockMeetingFindUnique(...a),
      updateMany: (...a: unknown[]) => mockMeetingUpdateMany(...a),
    },
    meetingPresence: {
      findFirst: (...a: unknown[]) => mockPresenceFindFirst(...a),
      create: (...a: unknown[]) => mockPresenceCreate(...a),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    appointmentParticipant: {
      findFirst: (...a: unknown[]) => mockParticipantFindFirst(...a),
      findMany: async () => [],
      updateMany: (...a: unknown[]) => mockParticipantUpdateMany(...a),
    },
    // No refund on any class seat.
    payment: { findMany: async () => [] },
    appointmentOccurrence: {
      findFirst: (...a: unknown[]) => mockOccurrenceFindFirst(...a),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    user: {
      findUnique: (...a: unknown[]) => mockUserFindUnique(...a),
    },
    collaborator: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
  };
  client.$transaction = (fn: (tx: typeof client) => unknown) => fn(client);
  return {
    __esModule: true,
    default: client,
  };
});

vi.mock("../../lib/stream-logger", () => ({
  streamLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

vi.mock("../../lib/rate-limit", () => ({
  meetingControlLimiter: {},
  meetingQaLimiter: {},
  meetingJoinLimiter: undefined,
  applyRateLimit: async () => null,
}));

import "../fixtures/host-time-locks-free";
import {
  getOccurrenceJoinState,
  getOccurrenceVMJoinState,
  REJOIN_GRACE_MS,
} from "../../lib/appointments/occurrences";
import { resolveMeetingAccess } from "../../lib/meetings/access";
import { isInCallChatAllowed } from "../../lib/meetings/room-ready";
import { computeOverrunBannerState } from "../../app/meetings/[id]/components/useOverrun";
import { slotStatus } from "../../components/appointments/SessionTimeline";
import { POST as joinPOST } from "../../app/api/meetings/[meetingId]/join/route";
import { POST as endPOST } from "../../app/api/meetings/[meetingId]/end/route";
import { POST as livePOST } from "../../app/api/meetings/[meetingId]/live/route";
import { POST as extendPOST } from "../../app/api/meetings/[meetingId]/extend/route";
import prisma from "../../lib/prisma";
import { getMockRedis } from "../../lib/redis-mock";

// A granted extension keeps its host atoms held; each case starts unheld.
afterEach(() => getMockRedis().clear());
import { reportSentryError } from "../../lib/observability/report";

const MINUTE = 60 * 1000;

function makeLiveMeetingRow(opts?: {
  startsInMs?: number;
  endsInMs?: number;
  endedAt?: Date | null;
  endedReason?: string | null;
  hostProfileId?: string | null;
  appointmentType?: "CONSULTATION" | "WEBINAR" | "CLASS";
  extendedSeconds?: number;
  completionStatus?: string;
  outcome?: string | null;
}) {
  const now = Date.now();
  const startsAt = new Date(now + (opts?.startsInMs ?? -10 * MINUTE));
  const endsAt = new Date(now + (opts?.endsInMs ?? 20 * MINUTE));
  const appointmentType = opts?.appointmentType ?? "CONSULTATION";
  const hostProfileId =
    opts?.hostProfileId === undefined ? "cp-host" : opts.hostProfileId;
  return {
    id: "ms-1",
    streamCallId: "occurrence-slot-1",
    appointmentOccurrenceId: "slot-1",
    endedAt: opts?.endedAt ?? null,
    endedReason: opts?.endedReason ?? null,
    extendedSeconds: opts?.extendedSeconds ?? 0,
    extensionsUsed: opts?.extendedSeconds ? 1 : 0,
    occurrence: {
      id: "slot-1",
      startsAt,
      endsAt,
      isTentative: false,
      completionStatus: opts?.completionStatus ?? "SCHEDULED",
      outcome: opts?.outcome ?? null,
      deletedAt: null,
      expertProfileId: hostProfileId,
      appointmentId: "appt-1",
      appointment: {
        id: "appt-1",
        appointmentType,
        deletedAt: null,
        extraOf: null,
        participants: [{ userId: "learner-1" }],
        consultation:
          appointmentType === "CONSULTATION"
            ? {
                status: "APPROVED",
                consultationPlan: {
                  screenShare: "NONE",
                  expertProfileId: hostProfileId,
                  recordingEnabled: true,
                },
              }
            : null,
        mentorship: null,
        webinar:
          appointmentType === "WEBINAR"
            ? {
                status: "SCHEDULED",
                webinarPlan: {
                  id: "wp-1",
                  expertProfileId: hostProfileId,
                  recordingEnabled: true,
                  collaborators: [],
                },
              }
            : null,
        class:
          appointmentType === "CLASS"
            ? {
                status: "SCHEDULED",
                classPlan: {
                  id: "cp-1",
                  expertProfileId: hostProfileId,
                  recordingEnabled: true,
                  collaborators: [],
                },
              }
            : null,
        trial: null,
      },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  sequence = [];
  mockCheckConsent.mockResolvedValue(true);
  mockGetSession.mockResolvedValue({
    user: { id: "user-host", banned: false },
  });
  mockUserFindUnique.mockResolvedValue({ expertProfile: { id: "cp-host" } });
  mockParticipantFindFirst.mockResolvedValue({ id: "seat-1" });
  mockMeetingFindUnique.mockResolvedValue(makeLiveMeetingRow());
  mockMeetingUpdateMany.mockResolvedValue({ count: 1 });
  mockPresenceFindFirst.mockResolvedValue(null);
  mockPresenceCreate.mockResolvedValue({});
  mockParticipantUpdateMany.mockResolvedValue({ count: 1 });
  mockUpsertUsersToStream.mockResolvedValue({ users: {} });
  mockGetOrCreate.mockResolvedValue({});
  mockUpdateCallMembers.mockResolvedValue({});
  mockUpdateUserPermissions.mockResolvedValue({});
  mockEnd.mockResolvedValue({});
  mockGoLive.mockResolvedValue({});
  mockOccurrenceFindFirst.mockResolvedValue(null);
  mockCallGet.mockResolvedValue({
    call: {
      settings: { limits: { max_duration_seconds: 4500 } },
      custom: {},
    },
  });
  mockCallUpdate.mockResolvedValue({});
});

describe("DPDP consent gate in resolveMeetingAccess", () => {
  it("refuses meeting access when STREAM_DATA_PROCESSING consent is missing or withdrawn", async () => {
    mockCheckConsent.mockResolvedValue(false);

    const access = await resolveMeetingAccess("occurrence-slot-1", "user-1");

    expect(access).toMatchObject({
      hasAccess: false,
      code: "CONSENT_REQUIRED",
    });
    expect(access.message).toMatch(/consent.*required/i);
  });

  it("grants host access to an occurrence-assigned Enterprise org expert when plan owner differs", async () => {
    const row = makeLiveMeetingRow({ hostProfileId: "cp-plan-owner" });
    row.occurrence.expertProfileId = "cp-org-expert";
    mockMeetingFindUnique.mockResolvedValue(row);
    mockUserFindUnique.mockResolvedValue({
      expertProfile: { id: "cp-org-expert" },
    });

    const access = await resolveMeetingAccess(
      "occurrence-slot-1",
      "user-org-expert",
    );
    expect(access.hasAccess).toBe(true);
    expect(access.role).toBe("host");
  });
});

describe("a seat whose own payment is under a bank dispute", () => {
  afterEach(() => mockDisputeFindFirst.mockResolvedValue(null));

  it("cannot join its class or webinar until the bank decides; a 1:1 learner still can", async () => {
    mockUserFindUnique.mockResolvedValue({ expertProfile: null });
    mockDisputeFindFirst.mockResolvedValue({ id: "dispute-1" });

    mockMeetingFindUnique.mockResolvedValue(
      makeLiveMeetingRow({ appointmentType: "WEBINAR" }),
    );
    const seat = await resolveMeetingAccess("occurrence-slot-1", "user-seat");
    expect(seat).toMatchObject({ hasAccess: false, reason: "unauthorized" });
    expect(seat.message).toMatch(/dispute/i);
    expect(mockDisputeFindFirst.mock.calls[0][0]).toMatchObject({
      where: { payment: { userId: "user-seat" } },
    });

    mockDisputeFindFirst.mockClear();
    mockMeetingFindUnique.mockResolvedValue(
      makeLiveMeetingRow({ hostProfileId: "cp-someone-else" }),
    );
    const learner = await resolveMeetingAccess("occurrence-slot-1", "user-1");
    expect(learner.hasAccess).toBe(true);
    expect(mockDisputeFindFirst).not.toHaveBeenCalled();
  });
});

describe("Dashboard 30m rejoin grace & mid-slot ended_early reopen", () => {
  it("keeps dashboard Join state joinable for 30 minutes after endsAt unless deliberately ended", () => {
    expect(REJOIN_GRACE_MS).toBe(30 * MINUTE);
    const now = new Date();
    const startsAt = new Date(now.getTime() - 75 * MINUTE);
    const endsAt = new Date(now.getTime() - 15 * MINUTE);

    expect(
      getOccurrenceJoinState(
        {
          id: "occ-1",
          startsAt,
          endsAt,
          isTentative: false,
          completionStatus: "COMPLETED",
          meeting: { id: "mtg-1", endedAt: null, endedReason: null },
        },
        { rejoinGraceMs: REJOIN_GRACE_MS, now },
      ),
    ).toBe("joinable");

    expect(
      getOccurrenceVMJoinState(
        {
          occurrenceId: "occ-1",
          appointmentId: "appt-1",
          startsAt,
          endsAt,
          isTentative: false,
          completionStatus: "COMPLETED",
          meetingEndedAt: null,
          meetingEndedReason: null,
          parked: false,
        },
        { now },
      ),
    ).toBe("joinable");

    expect(
      getOccurrenceJoinState(
        {
          id: "occ-1",
          startsAt,
          endsAt,
          isTentative: false,
          completionStatus: "COMPLETED",
          meeting: { id: "mtg-1", endedAt: endsAt, endedReason: "CALL_ENDED" },
        },
        { rejoinGraceMs: REJOIN_GRACE_MS, now },
      ),
    ).toBe("ended");
  });

  it("allows rejoin during the slot when endedReason is ended_early", () => {
    const now = new Date();
    const startsAt = new Date(now.getTime() - 10 * MINUTE);
    const endsAt = new Date(now.getTime() + 20 * MINUTE);

    expect(
      getOccurrenceJoinState(
        {
          id: "occ-1",
          startsAt,
          endsAt,
          isTentative: false,
          completionStatus: "SCHEDULED",
          meeting: {
            id: "mtg-1",
            endedAt: new Date(now.getTime() - 2 * MINUTE),
            endedReason: "ENDED_EARLY",
          },
        },
        { now },
      ),
    ).toBe("joinable");
  });
});

describe("POST /api/meetings/[meetingId]/join, /end, /live, /extend", () => {
  const params = Promise.resolve({ meetingId: "occurrence-slot-1" });
  const req = {} as never;

  it("upserts user before membership and leaves attendance writes to Stream webhooks on join", async () => {
    const res = await joinPOST(req, { params });

    expect(res.status).toBe(200);
    expect(sequence).toEqual(["upsertUsersToStream", "updateCallMembers"]);
    expect(mockPresenceCreate).not.toHaveBeenCalled();
    expect(mockParticipantUpdateMany).not.toHaveBeenCalled();
    expect(mockUpdateUserPermissions).not.toHaveBeenCalled();
  });

  it("grants publish permissions to WEBINAR and CLASS hosts on join", async () => {
    for (const appointmentType of ["WEBINAR", "CLASS"] as const) {
      mockUpdateUserPermissions.mockClear();
      mockMeetingFindUnique.mockResolvedValue(
        makeLiveMeetingRow({ appointmentType }),
      );

      const res = await joinPOST(req, { params });
      expect(res.status).toBe(200);
      expect(mockUpdateUserPermissions).toHaveBeenCalledWith({
        user_id: "user-host",
        grant_permissions: ["send-audio", "send-video", "screenshare"],
      });
    }
  });

  it("admits WEBINAR and CLASS attendees as viewers, with no permission write of their own", async () => {
    mockGetSession.mockResolvedValue({
      user: { id: "user-attendee", banned: false },
    });
    mockUserFindUnique.mockResolvedValue({ expertProfile: null });

    for (const appointmentType of ["WEBINAR", "CLASS"] as const) {
      mockUpdateUserPermissions.mockClear();
      mockMeetingFindUnique.mockResolvedValue(
        makeLiveMeetingRow({ appointmentType }),
      );

      const res = await joinPOST(req, { params });
      expect(res.status).toBe(200);
      expect(mockUpdateCallMembers).toHaveBeenLastCalledWith({
        update_members: [{ user_id: "user-attendee", role: "viewer" }],
      });
      expect(mockUpdateUserPermissions).not.toHaveBeenCalled();
    }
  });

  it("leaves 1:1 learner permissions untouched, since Stream rejects any name outside publish permissions", async () => {
    mockGetSession.mockResolvedValue({
      user: { id: "user-learner", banned: false },
    });
    mockUserFindUnique.mockResolvedValue({ expertProfile: null });
    mockMeetingFindUnique.mockResolvedValue(
      makeLiveMeetingRow({ appointmentType: "CONSULTATION" }),
    );

    const res = await joinPOST(req, { params });
    expect(res.status).toBe(200);
    expect(mockUpdateUserPermissions).not.toHaveBeenCalled();
  });

  it("ends the Stream call for the host and stamps Meeting.endedAt synchronously via CAS", async () => {
    mockMeetingUpdateMany.mockResolvedValueOnce({ count: 1 });
    const res = await endPOST(req, { params });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      ended: true,
      callId: "occurrence-slot-1",
    });
    expect(mockEnd).toHaveBeenCalledTimes(1);
    expect(mockMeetingUpdateMany).toHaveBeenCalledTimes(1);
  });

  it("transitions call to live for host and refuses participant on /live", async () => {
    const hostRes = await livePOST(req, { params });
    expect(hostRes.status).toBe(200);
    expect(mockGoLive).toHaveBeenCalledTimes(1);

    mockUserFindUnique.mockResolvedValue({ expertProfile: null });
    const participantRes = await livePOST(req, { params });
    expect(participantRes.status).toBe(403);
  });

  describe.each(["WEBINAR", "CLASS"] as const)(
    "a co-host starting a %s",
    (appointmentType) => {
      const row = (startsInMs: number, hostProfileId?: string | null) =>
        mockMeetingFindUnique.mockResolvedValue(
          makeLiveMeetingRow({ appointmentType, startsInMs, hostProfileId }),
        );
      beforeEach(() => {
        mockUserFindUnique.mockResolvedValue({
          expertProfile: { id: "cp-cohost" },
        });
        vi.mocked(prisma.collaborator.findFirst).mockResolvedValue({
          id: "col-1",
          role: appointmentType === "WEBINAR" ? "CO_HOST" : "CO_INSTRUCTOR",
        } as never);
      });
      afterEach(() =>
        vi.mocked(prisma.collaborator.findFirst).mockResolvedValue(null),
      );

      it("is refused before the booked start, with the time, and the join says so", async () => {
        row(5 * MINUTE);
        const res = await livePOST(req, { params });
        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.reason).toBe("before_start");
        expect(Date.parse(body.startsAt)).toBeGreaterThan(Date.now());
        expect(mockGoLive).not.toHaveBeenCalled();

        const joined = await joinPOST(req, { params });
        expect(await joined.json()).toMatchObject({
          coPresenter: true,
          startsLiveFrom: body.startsAt,
        });
      });

      it("may start it from the booked start on", async () => {
        row(-1);
        expect((await livePOST(req, { params })).status).toBe(200);
        expect(mockGoLive).toHaveBeenCalledTimes(1);
      });

      it("may start it early on a plan that names no expert, so somebody still can", async () => {
        row(5 * MINUTE, null);
        expect((await livePOST(req, { params })).status).toBe(200);
        const joined = await joinPOST(req, { params });
        expect(await joined.json()).not.toHaveProperty("startsLiveFrom");
      });

      it("leaves the plan's host free to start it early", async () => {
        mockUserFindUnique.mockResolvedValue({
          expertProfile: { id: "cp-host" },
        });
        row(5 * MINUTE);
        expect((await livePOST(req, { params })).status).toBe(200);
      });
    },
  );

  it("extends once through a Meeting CAS without moving endsAt, then answers 409 alreadyExtended or 409 on conflict", async () => {
    const okRes = await extendPOST(req, { params });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      extended: true,
      addedSeconds: 900,
      maxDurationSeconds: 5400,
      extensionsUsed: 1,
      hasConflictingNextBooking: false,
    });
    expect(mockMeetingUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "ms-1",
        endedAt: null,
        extensionsUsed: { equals: 0, lt: 1 },
      }),
      data: {
        extendedSeconds: { increment: 900 },
        extensionsUsed: { increment: 1 },
      },
    });
    expect(prisma.appointmentOccurrence.updateMany).not.toHaveBeenCalled();
    expect(mockCallUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        settings_override: expect.objectContaining({
          limits: { max_duration_seconds: 5400 },
          // The running room follows its plan's screen-share choice.
          screensharing: expect.objectContaining({ enabled: false }),
        }),
        custom: expect.objectContaining({
          extendedSeconds: 900,
          extensionsUsed: 1,
        }),
      }),
    );

    mockMeetingFindUnique.mockResolvedValue(
      makeLiveMeetingRow({ extendedSeconds: 900 }),
    );
    mockCallGet.mockResolvedValueOnce({
      call: {
        settings: { limits: { max_duration_seconds: 5400 } },
        custom: { extendedSeconds: 900, extensionsUsed: 1 },
      },
    });
    const secondRes = await extendPOST(req, { params });
    expect(secondRes.status).toBe(409);
    expect((await secondRes.json()).alreadyExtended).toBe(true);

    mockMeetingFindUnique.mockResolvedValue(makeLiveMeetingRow());
    mockOccurrenceFindFirst.mockResolvedValue({
      id: "next-slot",
      startsAt: new Date(Date.now() + 10 * MINUTE),
    });
    const conflictRes = await extendPOST(req, { params });
    expect(conflictRes.status).toBe(409);
    expect((await conflictRes.json()).hasConflictingNextBooking).toBe(true);
  });

  it("refuses to extend a session the outcome sweep already classified", async () => {
    mockMeetingFindUnique.mockResolvedValue(
      makeLiveMeetingRow({ completionStatus: "COMPLETED", outcome: "HELD" }),
    );

    const res = await extendPOST(req, { params });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "SESSION_NOT_EXTENDABLE" });
    expect(mockMeetingUpdateMany).not.toHaveBeenCalled();
    expect(mockCallUpdate).not.toHaveBeenCalled();
  });

  it("keeps the granted extension and answers 503 EXTEND_SYNC_PENDING when the Stream write fails", async () => {
    mockCallUpdate.mockRejectedValueOnce(new Error("stream write failed"));

    const res = await extendPOST(req, { params });

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "EXTEND_SYNC_PENDING" });
    expect(mockMeetingUpdateMany).toHaveBeenCalledTimes(1);
    expect(prisma.appointmentOccurrence.updateMany).not.toHaveBeenCalled();
    expect(vi.mocked(reportSentryError, { deep: true })).toHaveBeenCalledTimes(
      1,
    );
  });

  it("answers 503 and does not call call.update when call.get fails on /extend", async () => {
    mockCallGet.mockRejectedValueOnce(new Error("stream read failed"));

    const res = await extendPOST(req, { params });

    expect(res.status).toBe(503);
    expect(mockCallUpdate).not.toHaveBeenCalled();
  });

  it("refuses /join for a room Stream sealed, and offers only the host a reopen", async () => {
    mockMeetingFindUnique.mockResolvedValue(
      makeLiveMeetingRow({ endedAt: new Date(), endedReason: "STREAM_ENDED" }),
    );

    const hostRes = await joinPOST(req, { params });
    expect(hostRes.status).toBe(403);
    expect(await hostRes.json()).toMatchObject({
      code: "SESSION_ENDED",
      canReopen: true,
    });
    expect(mockUpdateCallMembers).not.toHaveBeenCalled();

    mockUserFindUnique.mockResolvedValue({ expertProfile: null });
    const participantRes = await joinPOST(req, { params });
    expect(participantRes.status).toBe(403);
    expect(await participantRes.json()).toMatchObject({
      code: "SESSION_ENDED",
      canReopen: false,
    });
  });
});

describe("OverrunBanner state & Trial in-call chat guard", () => {
  it("disables in-call chat for TRIAL and enables it for paid session types", () => {
    expect(isInCallChatAllowed("TRIAL")).toBe(false);
    expect(isInCallChatAllowed("CONSULTATION")).toBe(true);
    expect(isInCallChatAllowed("MENTORSHIP")).toBe(true);
    expect(isInCallChatAllowed("WEBINAR")).toBe(true);
    expect(isInCallChatAllowed("CLASS")).toBe(true);
  });

  it("transitions OverrunBanner across ending-soon (T-5m), overrun-grace (T+0), and cap-imminent (Cap-2m)", () => {
    const startsAt = new Date("2026-10-03T10:00:00.000Z");
    const endsAt = new Date("2026-10-03T11:00:00.000Z");

    expect(
      computeOverrunBannerState({
        startsAt,
        endsAt,
        now: new Date("2026-10-03T10:30:00.000Z"),
      }).phase,
    ).toBe("hidden");

    expect(
      computeOverrunBannerState({
        startsAt,
        endsAt,
        now: new Date("2026-10-03T10:56:00.000Z"),
      }).phase,
    ).toBe("ending-soon");

    expect(
      computeOverrunBannerState({
        startsAt,
        endsAt,
        now: new Date("2026-10-03T11:05:00.000Z"),
      }).phase,
    ).toBe("overrun-grace");

    expect(
      computeOverrunBannerState({
        startsAt,
        endsAt,
        now: new Date("2026-10-03T11:29:00.000Z"),
      }).phase,
    ).toBe("cap-imminent");
  });

  it("honors the 45-minute base floor for 30-minute sessions and prefers Stream timer_ends_at when present", () => {
    const startsAt = new Date("2026-10-03T10:00:00.000Z");
    const endsAt = new Date("2026-10-03T10:30:00.000Z");

    expect(
      computeOverrunBannerState({
        startsAt,
        endsAt,
        now: new Date("2026-10-03T10:59:00.000Z"),
      }).phase,
    ).toBe("overrun-grace");

    expect(
      computeOverrunBannerState({
        startsAt,
        endsAt,
        now: new Date("2026-10-03T11:14:00.000Z"),
      }).phase,
    ).toBe("cap-imminent");

    expect(
      computeOverrunBannerState({
        startsAt,
        endsAt,
        timerEndsAt: "2026-10-03T11:20:00.000Z",
        now: new Date("2026-10-03T11:14:00.000Z"),
      }).phase,
    ).toBe("overrun-grace");
  });

  it("maps post-reconciliation occurrence outcomes in SessionTimeline slotStatus", () => {
    const baseVm = {
      occurrenceId: "occ-1",
      appointmentId: "appt-1",
      startsAt: new Date(Date.now() - 120 * MINUTE),
      endsAt: new Date(Date.now() - 60 * MINUTE),
      isTentative: false,
      completionStatus: "COMPLETED",
      meetingId: "mtg-1",
      meetingEndedAt: new Date(Date.now() - 60 * MINUTE),
      meetingEndedReason: "CALL_ENDED",
      parked: false,
    };

    expect(slotStatus({ ...baseVm, outcome: "DELIVERED" }, 15 * MINUTE)).toBe(
      "completed",
    );
    expect(slotStatus({ ...baseVm, outcome: "CUT_SHORT" }, 15 * MINUTE)).toBe(
      "cutShort",
    );
    expect(
      slotStatus({ ...baseVm, outcome: "EXPERT_NO_SHOW" }, 15 * MINUTE),
    ).toBe("noShow");
    expect(
      slotStatus({ ...baseVm, outcome: "INCONCLUSIVE" }, 15 * MINUTE),
    ).toBe("inconclusive");
    expect(slotStatus({ ...baseVm, outcome: null }, 15 * MINUTE)).toBe(
      "completed",
    );
  });
});
