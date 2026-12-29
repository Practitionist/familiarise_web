/**
 * @vitest-environment node
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from "vitest";
const mockCallUpdate = vi.hoisted(() => vi.fn());
const mockCallMute = vi.hoisted(() => vi.fn());
const mockCallKick = vi.hoisted(() => vi.fn());
const mockReport = vi.hoisted(() => vi.fn());
const mockConsent = vi.hoisted(() => vi.fn());
/** An accepted presenter's row, as `teamCallRole` selects it. */
const acceptedCoHost = {
  role: "CO_HOST",
  expertProfileId: "ep-1",
  webinarPlan: { organizationId: null, expertProfileId: "ep-host" },
  classPlan: null,
};

type Intent = { nextRetryAt: Date; status: string };
/** The open `COLLAB_REVOKE` row as Postgres would hold it. */
let intent: Intent | null = vi.hoisted(() => null);

const mockDb = vi.hoisted(() => ({
  collaborator: { findFirst: vi.fn() },
  streamRevocationOutbox: {
    updateMany: vi.fn(async (args: unknown) => {
      const { where, data } = args as {
        where: { nextRetryAt?: Date };
        data: { status: string };
      };
      if (data.status !== "SENT" || !intent) return { count: 0 };
      if (where.nextRetryAt?.getTime() !== intent.nextRetryAt.getTime()) {
        return { count: 0 };
      }
      intent.status = "SENT";
      return { count: 1 };
    }),
    createMany: vi.fn(async (args: unknown) => {
      const { data } = args as { data: { nextRetryAt: Date }[] };
      intent = { nextRetryAt: data[0].nextRetryAt, status: "PENDING" };
      return { count: 1 };
    }),
  },
  webinar: { findMany: vi.fn() },
  appointmentParticipant: {
    updateMany: vi.fn(async function () {
      return { count: 0 };
    }),
    findMany: vi.fn(),
  },
  appointmentOccurrence: { findMany: vi.fn() },
  // No recording runs, so nobody's answer to one decides their voice.
  meeting: { findUnique: async () => ({ isRecording: false }) },
}));

vi.mock("../../lib/prisma", () => ({ __esModule: true, default: mockDb }));
vi.mock("../../lib/stream-client", () => ({
  getStreamVideoClient: () => ({
    video: {
      call: (_type: string, id: string) => ({
        updateCallMembers: (payload: unknown) => mockCallUpdate(id, payload),
        updateUserPermissions: (payload: unknown) => mockCallMute(id, payload),
        kickUser: (payload: unknown) => mockCallKick(id, payload),
      }),
    },
  }),
  isStreamConfigured: () => true,
  withStreamCircuitBreaker: (op: () => unknown) => op(),
  isExpectedStreamError: () => false,
}));
vi.mock("../../lib/stream/dm-eligibility", () => ({}));
vi.mock("../../lib/compliance/dpdp", () => ({
  checkConsent: (...args: unknown[]) => mockConsent(...args),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReport(...args),
}));

import { isUncappedRevocationKind } from "../../lib/stream/revocation-retry-policy";
import { resetThrottledCaptureForTesting } from "../../lib/observability/throttled-capture";

/** Loaded on first use, after the mocks above exist. */
const revocation = () => import("../../lib/stream/access-revocation");

const ref = { planType: "webinar", planId: "plan-1" } as const;
const liveRoom = (appointmentId: string, streamCallId: string) => ({
  appointmentId,
  appointment: { extraOfAppointmentId: null },
  meeting: { streamCallId },
});
const collabIntent = {
  kind: "COLLAB_REVOKE",
  userId: "u-1",
  planId: "plan-1",
  planType: "WEBINAR",
};

beforeEach(() => {
  vi.clearAllMocks();
  resetThrottledCaptureForTesting();
  intent = null;
  mockDb.collaborator.findFirst.mockResolvedValue(null);
  mockDb.webinar.findMany.mockResolvedValue([
    { id: "w-1", appointment: { id: "a-1" } },
    { id: "w-2", appointment: { id: "a-2" } },
  ]);
  mockDb.appointmentParticipant.findMany.mockResolvedValue([]);
  mockDb.appointmentOccurrence.findMany.mockResolvedValue([]);
  mockConsent.mockResolvedValue(true);
  mockCallUpdate.mockResolvedValue({});
  mockCallMute.mockResolvedValue({});
  mockCallKick.mockResolvedValue({});
});

describe("a collaborator's revocation intent", () => {
  it("is written through the ending transaction at a generation it returns", async () => {
    const tx = {
      streamRevocationOutbox: {
        updateMany: vi.fn(async function () {
          return { count: 0 };
        }),
        createMany: vi.fn(async function () {
          return { count: 1 };
        }),
      },
    };

    const { persistCollaboratorRevocationInTx } = await revocation();
    const generation = await persistCollaboratorRevocationInTx(
      tx as unknown as Parameters<typeof persistCollaboratorRevocationInTx>[0],
      ref,
      "u-1",
    );

    expect(tx.streamRevocationOutbox.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ ...collabIntent, nextRetryAt: generation }),
      ],
      skipDuplicates: true,
    });
    expect(generation.getTime()).toBeGreaterThan(Date.now());
    expect(mockDb.streamRevocationOutbox.createMany).not.toHaveBeenCalled();
  });

  it("is written before any lookup or Stream call when the caller holds no generation", async () => {
    await (await revocation()).revokeCollaboratorAccess(ref, "u-1");

    const written = mockDb.streamRevocationOutbox.createMany.mock;
    expect(written.calls[0][0]).toMatchObject({ data: [collabIntent] });
    const firstOf = (mock: Mock) => mock.mock.invocationCallOrder[0];
    expect(written.invocationCallOrder[0]).toBeLessThan(
      firstOf(mockDb.collaborator.findFirst),
    );
    expect(written.invocationCallOrder[0]).toBeLessThan(
      firstOf(mockDb.appointmentOccurrence.findMany),
    );
    expect(intent?.status).toBe("SENT");
  });

  it("settles only the generation it owns, so a row re-armed during the drive stays owed", async () => {
    mockDb.appointmentOccurrence.findMany.mockResolvedValue([
      liveRoom("a-1", "occurrence-1"),
    ]);
    mockCallUpdate.mockImplementationOnce(async () => {
      if (intent) intent.nextRetryAt = new Date(Date.now() + 10 * 60_000);
      return {};
    });

    await (await revocation()).revokeCollaboratorAccess(ref, "u-1");

    expect(mockCallUpdate).toHaveBeenCalledTimes(1);
    expect(intent?.status).toBe("PENDING");
  });
});

describe("a collaboration accepted again", () => {
  it("keeps or gets back its room place from a revocation written before it", async () => {
    mockDb.collaborator.findFirst.mockResolvedValue(acceptedCoHost);
    mockDb.appointmentOccurrence.findMany.mockResolvedValue([
      liveRoom("a-1", "occurrence-1"),
    ]);

    await (await revocation()).revokeCollaboratorAccess(ref, "u-1");

    expect(mockDb.collaborator.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          webinarPlanId: "plan-1",
          status: "ACCEPTED",
          expertProfile: { userId: "u-1", deletedAt: null },
        },
      }),
    );
    expect(mockCallUpdate.mock.calls).toEqual([
      [
        "occurrence-1",
        { update_members: [{ user_id: "u-1", role: "co_presenter" }] },
      ],
    ]);
    expect(mockCallMute.mock.calls).toEqual([
      [
        "occurrence-1",
        {
          user_id: "u-1",
          grant_permissions: ["send-audio", "send-video", "screenshare"],
        },
      ],
    ]);
    expect(mockCallKick).not.toHaveBeenCalled();
    expect(intent?.status).toBe("SENT");
  });

  it("is not put in a room without the person's consent, which the join route asks for", async () => {
    mockDb.collaborator.findFirst.mockResolvedValue(acceptedCoHost);
    mockConsent.mockResolvedValue(false);
    mockDb.appointmentOccurrence.findMany.mockResolvedValue([
      liveRoom("a-1", "occurrence-1"),
    ]);

    await (await revocation()).revokeCollaboratorAccess(ref, "u-1");

    expect(mockCallUpdate).not.toHaveBeenCalled();
    expect(mockCallMute).not.toHaveBeenCalled();
    expect(intent?.status).toBe("SENT");
  });
});

describe("the drive", () => {
  it("keeps a paid learner seat's room without publish, leaves the rest, and leaves chat to the reconciler", async () => {
    mockDb.appointmentOccurrence.findMany.mockResolvedValue([
      liveRoom("a-1", "occurrence-1"),
      liveRoom("a-2", "occurrence-2"),
    ]);
    mockDb.appointmentParticipant.findMany.mockResolvedValue([
      { appointmentId: "a-2" },
    ]);

    await (await revocation()).revokeCollaboratorAccess(ref, "u-1");

    expect(mockCallUpdate.mock.calls).toEqual([
      ["occurrence-1", { remove_members: ["u-1"] }],
      [
        "occurrence-2",
        { update_members: [{ user_id: "u-1", role: "viewer" }] },
      ],
    ]);
    const mute = {
      user_id: "u-1",
      revoke_permissions: ["send-audio", "send-video", "screenshare"],
    };
    expect(mockCallMute.mock.calls).toEqual([
      ["occurrence-1", mute],
      ["occurrence-2", mute],
    ]);
    expect(mockDb.appointmentParticipant.updateMany).not.toHaveBeenCalled();
  });

  it("leaves a seat holder's old role in place when their publish could not be taken, so the join route and the sweep still see it", async () => {
    mockDb.appointmentOccurrence.findMany.mockResolvedValue([
      liveRoom("a-1", "occurrence-1"),
    ]);
    mockDb.appointmentParticipant.findMany.mockResolvedValue([
      { appointmentId: "a-1" },
    ]);
    mockCallMute.mockRejectedValueOnce(new Error("timeout"));

    await (await revocation()).revokeCollaboratorAccess(ref, "u-1");

    expect(mockCallUpdate).not.toHaveBeenCalled();
    expect(intent?.status).toBe("PENDING");
  });
});

describe("the drive's time budget", () => {
  const drive = async (deadlineMs: number) =>
    (
      await import("../../lib/stream/collaborator-access")
    ).driveCollaboratorRevocation(ref, "u-1", deadlineMs);
  let now: number;
  let clock: MockInstance<typeof Date.now>;

  beforeEach(() => {
    now = 1_000;
    clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    mockDb.appointmentOccurrence.findMany.mockResolvedValue([
      liveRoom("a-1", "occurrence-1"),
      liveRoom("a-2", "occurrence-2"),
    ]);
  });
  afterEach(() => clock.mockRestore());

  it("starts no room write after the deadline and returns the unfinished rooms as owed", async () => {
    mockDb.webinar.findMany.mockResolvedValue([]);
    mockCallUpdate.mockImplementationOnce(async () => {
      now = 5_000;
      return {};
    });

    await expect(drive(2_000)).resolves.toBe(
      "2 of 2 calls not finished within the time budget",
    );

    expect(mockCallUpdate.mock.calls).toEqual([
      ["occurrence-1", { remove_members: ["u-1"] }],
    ]);
    expect(mockCallMute).not.toHaveBeenCalled();
    expect(mockCallKick).not.toHaveBeenCalled();
  });

  it("keeps a room write that failed before the deadline counted as failed", async () => {
    mockDb.webinar.findMany.mockResolvedValue([]);
    mockCallUpdate.mockImplementationOnce(async () => {
      now = 5_000;
      throw new Error("stream down");
    });

    await expect(drive(2_000)).resolves.toBe(
      "1 of 2 calls not updated; 1 of 2 calls not finished within the time budget",
    );
  });
});

describe("the grant fence", () => {
  it("leaves a grant whose collaboration is still accepted", async () => {
    mockDb.collaborator.findFirst.mockResolvedValue(acceptedCoHost);

    await expect(
      (await revocation()).fenceCollaboratorGrant(ref, "u-1"),
    ).resolves.toEqual({
      verified: true,
      lost: false,
    });
    expect(mockDb.streamRevocationOutbox.createMany).not.toHaveBeenCalled();
  });

  it("takes the grant back when the collaboration has ended", async () => {
    await expect(
      (await revocation()).fenceCollaboratorGrant(ref, "u-1"),
    ).resolves.toEqual({
      verified: true,
      lost: true,
    });

    expect(mockDb.appointmentOccurrence.findMany).toHaveBeenCalled();
    expect(intent?.status).toBe("SENT");
  });

  it("persists the intent for the sweep, and vouches for nothing, when the row cannot be read", async () => {
    mockDb.collaborator.findFirst.mockRejectedValueOnce(
      new Error("db timeout"),
    );

    await expect(
      (await revocation()).fenceCollaboratorGrant(ref, "u-1"),
    ).resolves.toEqual({
      verified: false,
    });

    expect(mockDb.streamRevocationOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining(collabIntent)],
      }),
    );
    expect(mockCallUpdate).not.toHaveBeenCalled();
    expect(intent?.status).toBe("PENDING");
    expect(mockReport).toHaveBeenCalledTimes(1);
  });
});

describe("the re-check after the writes", () => {
  beforeEach(() => {
    mockDb.appointmentOccurrence.findMany.mockResolvedValue([
      liveRoom("a-1", "occurrence-1"),
    ]);
  });

  it("finishes the removal of a person whose seat was refunded during the write that kept them as a viewer", async () => {
    let seats = [{ appointmentId: "a-1" }];
    mockDb.appointmentParticipant.findMany.mockImplementation(
      async () => seats,
    );
    // The refund commits after the seat was read, and its own revocation has already gone by.
    mockCallUpdate.mockImplementationOnce(async () => {
      seats = [];
      return {};
    });

    await (await revocation()).revokeCollaboratorAccess(ref, "u-1");

    expect(mockCallUpdate.mock.calls.map(([, payload]) => payload)).toEqual([
      { update_members: [{ user_id: "u-1", role: "viewer" }] },
      { remove_members: ["u-1"] },
    ]);
    expect(mockCallKick).toHaveBeenCalledWith("occurrence-1", {
      user_id: "u-1",
    });
    expect(intent?.status).toBe("SENT");
  });

  it("that cannot be read leaves the place owed at a fresh generation", async () => {
    mockDb.collaborator.findFirst
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("db timeout"));

    await (await revocation()).revokeCollaboratorAccess(ref, "u-1");

    expect(mockDb.streamRevocationOutbox.createMany).toHaveBeenCalledTimes(2);
    expect(intent?.status).toBe("PENDING");
  });

  it("stops after a bounded number of passes and leaves a place that keeps changing owed", async () => {
    let held = false;
    mockDb.collaborator.findFirst.mockImplementation(async () => {
      held = !held;
      return held ? null : acceptedCoHost;
    });

    await (await revocation()).revokeCollaboratorAccess(ref, "u-1");

    expect(mockCallUpdate).toHaveBeenCalledTimes(3);
    expect(intent?.status).toBe("PENDING");
  });

  it("of seat holders made viewers persists every place it cannot read, in one write", async () => {
    const findMany = vi.fn().mockRejectedValue(new Error("db timeout"));
    Object.assign(mockDb.collaborator, { findMany });

    await (await revocation()).restoreTeamPlaces(ref, ["u-1", "u-2"]);

    expect(mockDb.streamRevocationOutbox.createMany).toHaveBeenCalledTimes(1);
    expect(mockDb.streamRevocationOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining(collabIntent),
          expect.objectContaining({ ...collabIntent, userId: "u-2" }),
        ],
      }),
    );
    expect(mockCallUpdate).not.toHaveBeenCalled();
  });
});

describe("retry policy", () => {
  it("never gives up on a collaborator revocation", () => {
    expect(isUncappedRevocationKind("COLLAB_REVOKE")).toBe(true);
  });
});
