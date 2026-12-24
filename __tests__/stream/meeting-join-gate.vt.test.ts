/**
 * @vitest-environment node
 */

/**
 * The admit route authorizes before it touches Stream, never creates the call
 * (provisioning is the only creator), refuses a missing room with a typed 409,
 * writes the call role each person's access earns, and enforces Stream SDK
 * enum contracts on updateCallMembers and updateUserPermissions.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockGetSession = vi.hoisted(() => vi.fn());
const mockResolveMeetingAccess = vi.hoisted(() => vi.fn());
const mockGetOrCreate = vi.hoisted(() => vi.fn());
const mockUpdateCallMembers = vi.hoisted(() => vi.fn());
const mockUpdateUserPermissions = vi.hoisted(() => vi.fn());
const mockQueryMembers = vi.hoisted(() => vi.fn());
const mockUpsertUsersToStream = vi.hoisted(() => vi.fn());

/** Ordered log of what the route did, so we can assert sequence, not just calls. */
let sequence: string[] = vi.hoisted(() => []);

vi.mock("../../lib/auth", () => ({
  auth: { api: { getSession: (...a: unknown[]) => mockGetSession(...a) } },
}));

vi.mock("next/headers", () => ({
  cookies: undefined,
  headers: async () => new Headers(),
}));

// This suite drives the gate, not the limiter; one user makes more calls here
// than the per-user join limit allows in a minute.
vi.mock("../../lib/rate-limit", () => ({
  meetingJoinLimiter: {},
  applyRateLimit: async () => null,
}));

vi.mock("../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: (...a: unknown[]) => mockUpsertUsersToStream(...a),
}));

vi.mock("../../lib/meetings/access", () => ({
  resolveMeetingAccess: (...a: unknown[]) => {
    sequence.push("resolveMeetingAccess");
    return mockResolveMeetingAccess(...a);
  },
}));

// vi.mock is hoisted above every const in this file, so the class has to be
// built INSIDE the factory and read back off the mocked module below.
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
          getOrCreate: async (...a: unknown[]) => {
            const { assertValidGetOrCreateCall } = await vi.importActual<
              typeof import("../../lib/stream/video-contracts")
            >("../../lib/stream/video-contracts");
            assertValidGetOrCreateCall(a[0]);
            sequence.push("getOrCreate");
            return mockGetOrCreate(...a);
          },
          updateCallMembers: async (...a: unknown[]) => {
            const { assertValidUpdateCallMembers } = await vi.importActual<
              typeof import("../../lib/stream/video-contracts")
            >("../../lib/stream/video-contracts");
            assertValidUpdateCallMembers(a[0]);
            sequence.push("updateCallMembers");
            return mockUpdateCallMembers(...a);
          },
          queryMembers: (...a: unknown[]) => mockQueryMembers(...a),
          updateUserPermissions: async (...a: unknown[]) => {
            const { assertValidUpdateUserPermissions } = await vi.importActual<
              typeof import("../../lib/stream/video-contracts")
            >("../../lib/stream/video-contracts");
            assertValidUpdateUserPermissions(a[0]);
            return mockUpdateUserPermissions(...a);
          },
        }),
      },
    };
  }),
}));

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

// Only the second half of this file uses it: the route never touches prisma,
// but the REAL resolveMeetingAccess — exercised below through requireActual —
// is nothing but database reads.
// The seat fence has its own suite; here every grant re-checks as still admitted.
const mockCollaboratorFence = vi.hoisted(() => vi.fn());
vi.mock("../../lib/stream/access-revocation", () => ({
  fenceSeatGrants: vi.fn(async function () {
    return { verified: true, lost: [] };
  }),
  fenceCollaboratorGrant: (...args: unknown[]) =>
    mockCollaboratorFence(...args),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    meeting: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    appointmentOccurrence: { findMany: vi.fn(), findFirst: vi.fn() },
    appointmentParticipant: { findFirst: vi.fn() },
    collaborator: { findFirst: vi.fn() },
    consentArtifact: { findFirst: vi.fn() },
  },
}));

import "../fixtures/no-open-dispute.vt";
import { bookingIsFrozen } from "../../lib/payments/dispute-guard";
import { POST } from "../../app/api/meetings/[meetingId]/join/route";
// The mocked class — `instanceof` in the route must match what we throw here.
import { StreamUnavailableError } from "../../lib/stream-client";
import { reportSentryError } from "../../lib/observability/report";
import { resetThrottledCaptureForTesting } from "../../lib/observability/throttled-capture";

const params = Promise.resolve({ meetingId: "slot-abc" });
const req = {} as never;

beforeEach(() => {
  vi.clearAllMocks();
  resetThrottledCaptureForTesting();
  sequence = [];
  mockGetSession.mockResolvedValue({
    user: { id: "user_1", banned: false },
  });
  mockResolveMeetingAccess.mockResolvedValue({
    hasAccess: true,
    role: "participant",
    message: "Access granted as participant",
    reason: "granted",
    streamCallId: "slot-abc",
  });
  mockGetOrCreate.mockResolvedValue({});
  mockUpdateCallMembers.mockResolvedValue({});
  mockUpdateUserPermissions.mockResolvedValue({});
  mockQueryMembers.mockResolvedValue({ members: [] });
  mockUpsertUsersToStream.mockResolvedValue({ users: {} });
});

describe("POST /api/meetings/[meetingId]/join", () => {
  it("authorizes BEFORE it touches the call, and never creates it", async () => {
    await POST(req, { params });

    expect(sequence).toEqual(["resolveMeetingAccess", "updateCallMembers"]);
    expect(mockGetOrCreate).not.toHaveBeenCalled();
  });

  it("skips the membership write when a webinar attendee already holds the role", async () => {
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: "participant",
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: { appointmentType: "WEBINAR" },
    });
    mockQueryMembers.mockResolvedValue({
      members: [{ user_id: "user_1", role: "viewer" }],
    });

    const res = await POST(req, { params });

    expect(res.status).toBe(200);
    expect(mockUpdateCallMembers).not.toHaveBeenCalled();
    // A stage grant the learner holds is a permission of its own, so nothing here may undo it.
    expect(mockUpdateUserPermissions).not.toHaveBeenCalled();
  });

  it("writes the membership when a webinar attendee is not yet a member", async () => {
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: "participant",
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: { appointmentType: "WEBINAR" },
    });

    await POST(req, { params });

    expect(mockUpdateCallMembers.mock.calls).toEqual([
      [{ update_members: [{ user_id: "user_1", role: "viewer" }] }],
    ]);
    expect(mockUpdateUserPermissions).not.toHaveBeenCalled();
  });

  it("takes the publish rights of a former role away with it", async () => {
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: "participant",
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: { appointmentType: "CLASS" },
    });
    mockQueryMembers.mockResolvedValue({
      members: [{ user_id: "user_1", role: "co_presenter" }],
    });
    // The former role stays until the revoke lands, so a failed one is tried again.
    mockUpdateUserPermissions.mockRejectedValueOnce(new Error("timeout"));
    expect((await POST(req, { params })).status).toBe(500);
    expect(mockUpdateCallMembers).not.toHaveBeenCalled();
    mockUpdateUserPermissions.mockClear();

    await POST(req, { params });

    expect(mockUpdateCallMembers).toHaveBeenCalledWith({
      update_members: [{ user_id: "user_1", role: "viewer" }],
    });
    expect(mockUpdateUserPermissions.mock.calls).toEqual([
      [
        {
          user_id: "user_1",
          revoke_permissions: ["send-audio", "send-video", "screenshare"],
        },
      ],
    ]);
  });

  it("treats a failed member read as a possible former role: publish is revoked before the viewer role is written", async () => {
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: "participant",
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: { appointmentType: "WEBINAR" },
    });
    mockQueryMembers.mockRejectedValueOnce(new Error("stream down"));
    const revoke = {
      user_id: "user_1",
      revoke_permissions: ["send-audio", "send-video", "screenshare"],
    };

    // A revoke that fails leaves the old role in place, so nothing hides it from the next join.
    mockUpdateUserPermissions.mockRejectedValueOnce(new Error("timeout"));
    expect((await POST(req, { params })).status).toBe(500);
    expect(mockUpdateCallMembers).not.toHaveBeenCalled();

    mockQueryMembers.mockRejectedValueOnce(new Error("stream down"));
    expect((await POST(req, { params })).status).toBe(200);
    expect(mockUpdateUserPermissions).toHaveBeenLastCalledWith(revoke);
    expect(mockUpdateCallMembers.mock.calls).toEqual([
      [{ update_members: [{ user_id: "user_1", role: "viewer" }] }],
    ]);
    expect(mockUpdateUserPermissions.mock.invocationCallOrder[1]).toBeLessThan(
      mockUpdateCallMembers.mock.invocationCallOrder[0],
    );

    // The next join reads the viewer role and has nothing left to take back.
    mockQueryMembers.mockResolvedValue({
      members: [{ user_id: "user_1", role: "viewer" }],
    });
    expect((await POST(req, { params })).status).toBe(200);
    expect(mockUpdateUserPermissions).toHaveBeenCalledTimes(2);
  });

  it("answers a missing room with the typed 409 when the member read failed for the same reason", async () => {
    const missing = Object.assign(new Error("Can't find call"), {
      status: 404,
      code: 16,
    });
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: "participant",
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: { appointmentType: "WEBINAR" },
    });
    mockQueryMembers.mockRejectedValue(missing);
    mockUpdateUserPermissions.mockRejectedValue(missing);

    const res = await POST(req, {
      params: Promise.resolve({ meetingId: "slot-missing-room" }),
    });

    expect(res.status).toBe(409);
  });

  it("writes when an existing member holds a different role", async () => {
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: "host",
      coPresenter: true,
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: { appointmentType: "WEBINAR" },
    });
    mockQueryMembers.mockResolvedValue({
      members: [{ user_id: "user_1", role: "call_member" }],
    });

    await POST(req, { params });

    expect(mockUpdateCallMembers).toHaveBeenCalledWith({
      update_members: [{ user_id: "user_1", role: "co_presenter" }],
    });
  });

  it("tells a co-presenter's room that it joined as one, and says nothing of it to the plan's host", async () => {
    const granted = {
      hasAccess: true,
      role: "host",
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: { appointmentType: "WEBINAR" },
    };
    mockResolveMeetingAccess.mockResolvedValue({
      ...granted,
      coPresenter: true,
    });
    const coPresenter = await (await POST(req, { params })).json();
    expect(coPresenter).toMatchObject({ role: "host", coPresenter: true });

    mockResolveMeetingAccess.mockResolvedValue(granted);
    const host = await (await POST(req, { params })).json();
    expect(host.role).toBe("host");
    expect(host).not.toHaveProperty("coPresenter");
  });

  it("refuses a Meeting row whose Stream call is missing with a typed 409, without spending an error event", async () => {
    mockUpdateCallMembers.mockRejectedValue(
      Object.assign(new Error("Can't find call"), { status: 404, code: 16 }),
    );

    const res = await POST(req, {
      params: Promise.resolve({ meetingId: "slot-first-refusal" }),
    });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ROOM_NOT_PROVISIONED");
    expect(mockGetOrCreate).not.toHaveBeenCalled();
    expect(reportSentryError).not.toHaveBeenCalled();
  });

  it("reports ROOM_NOT_PROVISIONED when the room is still missing after the client's self-heal", async () => {
    mockUpdateCallMembers.mockRejectedValue(
      Object.assign(new Error("Can't find call"), { status: 404, code: 16 }),
    );
    const repeatParams = Promise.resolve({
      meetingId: "slot-never-provisions",
    });

    await POST(req, { params: repeatParams });
    expect(reportSentryError).not.toHaveBeenCalled();

    const res = await POST(req, { params: repeatParams });

    expect(res.status).toBe(409);
    expect(reportSentryError).toHaveBeenCalledTimes(1);
    expect(reportSentryError).toHaveBeenCalledWith(
      new Error("ROOM_NOT_PROVISIONED"),
      expect.objectContaining({ op: "meetings.join" }),
    );
  });

  it("treats a refusal after the heal window as a fresh first refusal", async () => {
    mockUpdateCallMembers.mockRejectedValue(
      Object.assign(new Error("Can't find call"), { status: 404, code: 16 }),
    );
    const windowParams = Promise.resolve({ meetingId: "slot-window" });
    const now = vi.spyOn(Date, "now");

    now.mockReturnValue(1_000_000);
    await POST(req, { params: windowParams });
    now.mockReturnValue(1_000_000 + 121_000);
    await POST(req, { params: windowParams });
    now.mockRestore();

    expect(reportSentryError).not.toHaveBeenCalled();
  });

  it("treats a bare 404 without Stream's not-found code as a fault", async () => {
    mockUpdateCallMembers.mockRejectedValue(
      Object.assign(new Error("Not Found"), { status: 404 }),
    );

    const res = await POST(req, { params });

    expect(res.status).toBe(500);
  });

  it("syncs the caller to Stream before naming them as a member", async () => {
    await POST(req, { params });

    // Stream refuses an operation naming a user it does not hold, and a token
    // alone never creates one.
    expect(mockUpsertUsersToStream).toHaveBeenCalled();
    expect(mockUpsertUsersToStream.mock.invocationCallOrder[0]).toBeLessThan(
      mockUpdateCallMembers.mock.invocationCallOrder[0],
    );
  });

  it("creates nothing at all when access is refused", async () => {
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: false,
      role: null,
      message: "You are not authorized to join this meeting",
      reason: "unauthorized",
    });

    const res = await POST(req, { params });

    expect(res.status).toBe(403);
    expect(mockGetOrCreate).not.toHaveBeenCalled();
    expect(mockUpdateCallMembers).not.toHaveBeenCalled();
  });

  it("404s a meeting that does not exist, without creating it", async () => {
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: false,
      role: null,
      message: "Meeting not found",
      reason: "not_found",
    });

    const res = await POST(req, { params });

    expect(res.status).toBe(404);
    expect(mockGetOrCreate).not.toHaveBeenCalled();
  });

  it("picks the status from `reason`, not from the message text", async () => {
    // Both routes used to compare `message` to the literal "Meeting not found",
    // so rewording a user-facing string silently turned a 404 into a 403 in two
    // places at once. A reworded message with the same reason must still 404.
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: false,
      role: null,
      message: "We couldn't find that meeting.",
      reason: "not_found",
    });

    const res = await POST(req, { params });

    expect(res.status).toBe(404);
  });

  it("a 1:1 learner is written as call_member", async () => {
    await POST(req, { params });

    expect(mockUpdateCallMembers).toHaveBeenCalledWith({
      update_members: [{ user_id: "user_1", role: "call_member" }],
    });
  });

  it("a host is written as host", async () => {
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: "host",
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: { appointmentType: "CONSULTATION" },
    });

    await POST(req, { params });

    expect(mockUpdateCallMembers).toHaveBeenCalledWith({
      update_members: [{ user_id: "user_1", role: "host" }],
    });
  });

  it.each([
    ["a presenter falls back to call_member, never host", true, 200],
    ["a learner is never given a publishing role instead", false, 500],
  ])("on a role the app lacks, %s", async (_name, coPresenter, status) => {
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: coPresenter ? "host" : "participant",
      coPresenter,
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: { appointmentType: "WEBINAR" },
    });
    mockUpdateCallMembers.mockRejectedValueOnce(
      Object.assign(new Error("role does not exist"), { status: 400 }),
    );

    const res = await POST(req, { params });

    expect(res.status).toBe(status);
    expect(
      mockUpdateCallMembers.mock.calls.map(([w]) => w.update_members[0].role),
    ).toEqual(coPresenter ? ["co_presenter", "call_member"] : ["viewer"]);
  });

  it("grants an accepted co-presenter the co_presenter call role", async () => {
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: "host",
      coPresenter: true,
      message: "Access granted as accepted co-presenter",
      reason: "granted",
      streamCallId: "slot-abc",
    });

    await POST(req, { params });

    expect(mockUpdateCallMembers).toHaveBeenCalledWith({
      update_members: [{ user_id: "user_1", role: "co_presenter" }],
    });
  });

  it.each([
    [
      "a presenter keeps every publish permission",
      { role: "host", coPresenter: true },
      [{ grant_permissions: ["send-audio", "send-video", "screenshare"] }],
    ],
    [
      "speaking crew talk, show their camera and share a screen",
      { role: "participant", speakingCrew: true },
      [{ grant_permissions: ["send-audio", "send-video", "screenshare"] }],
    ],
    ["support crew join as attendees", { role: "participant" }, []],
  ])("on joining a webinar, %s", async (_name, tier, permissionWrites) => {
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      ...tier,
      collaboratorOf: { planType: "webinar", planId: "plan-1" },
      message: "Access granted as accepted collaborator",
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: { id: "appt-1", appointmentType: "WEBINAR" },
    });
    mockCollaboratorFence.mockResolvedValue({ verified: true, lost: false });

    const res = await POST(req, { params });

    expect(res.status).toBe(200);
    expect(mockUpdateUserPermissions.mock.calls).toEqual(
      permissionWrites.map((write) => [{ user_id: "user_1", ...write }]),
    );
  });

  it("re-checks a collaborator after the grant: an ended one is refused, an unread one is never admitted", async () => {
    const plan = { planType: "webinar", planId: "plan-1" };
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: "host",
      coPresenter: true,
      collaboratorOf: plan,
      message: "Access granted as accepted co-presenter",
      reason: "granted",
      streamCallId: "slot-abc",
    });
    mockCollaboratorFence.mockResolvedValueOnce({ verified: true, lost: true });
    mockCollaboratorFence.mockResolvedValueOnce({ verified: false });
    mockCollaboratorFence.mockResolvedValueOnce({
      verified: true,
      lost: false,
    });

    const ended = await POST(req, { params });
    const unread = await POST(req, { params });
    const admitted = await POST(req, { params });

    expect(mockCollaboratorFence).toHaveBeenCalledWith(plan, "user_1");
    expect(ended.status).toBe(403);
    await expect(ended.json()).resolves.toMatchObject({
      code: "COLLABORATION_ENDED",
    });
    expect(unread.status).toBe(503);
    expect(admitted.status).toBe(200);
  });

  it("never re-checks a collaboration for a caller admitted another way", async () => {
    const res = await POST(req, { params });

    expect(res.status).toBe(200);
    expect(mockCollaboratorFence).not.toHaveBeenCalled();
  });

  it("refuses a suspended account before touching Stream", async () => {
    mockGetSession.mockResolvedValue({ user: { id: "user_1", banned: true } });

    const res = await POST(req, { params });

    expect(res.status).toBe(403);
    expect(sequence).toEqual([]);
  });

  it("reports a Stream outage as 503, not 500", async () => {
    // A provider outage is not our fault and not the caller's. 500 puts it in
    // the "we broke something" bucket and, worse, the client used to render any
    // non-ok response as "You are not authorized to join this meeting" — telling
    // a legitimate participant they had been refused when Stream was simply down.
    mockUpdateCallMembers.mockRejectedValue(new StreamUnavailableError());

    const res = await POST(req, { params });

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toMatch(/temporarily unavailable/i);
    // No `reason` — that field marks an authorization verdict, and this is not one.
    expect(body.reason).toBeUndefined();
  });

  it("keeps a Stream 5xx out of Sentry, because the client retries it", async () => {
    mockUpdateCallMembers.mockRejectedValue(
      Object.assign(new Error("upstream"), { status: 502 }),
    );

    const res = await POST(req, { params });

    expect(res.status).toBe(503);
    expect(reportSentryError).not.toHaveBeenCalled();
  });

  it("still reports a genuine fault as 500", async () => {
    mockUpdateCallMembers.mockRejectedValue(new Error("boom"));

    const res = await POST(req, { params });

    expect(res.status).toBe(500);
  });

  it("refuses an unauthenticated caller", async () => {
    mockGetSession.mockResolvedValue(null);

    const res = await POST(req, { params });

    expect(res.status).toBe(401);
    expect(sequence).toEqual([]);
  });

  it("grants publish permissions to a webinar host or co-presenter and leaves an attendee a viewer", async () => {
    const startsAt = new Date(Date.now() + 5 * 60 * 1000);
    const endsAt = new Date(Date.now() + 65 * 60 * 1000);
    mockGetSession.mockResolvedValue({
      user: { id: "cohost_1", banned: false },
    });
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: "host",
      coPresenter: true,
      message: "Access granted as accepted co-presenter",
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: {
        id: "appt-webinar-1",
        appointmentType: "WEBINAR",
        webinar: {
          webinarPlan: {
            title: "Scaling Architecture Webinar",
            expertProfile: { userId: "owner_1" },
          },
        },
      },
      occurrence: {
        id: "occ-w1",
        appointmentId: "appt-webinar-1",
        startsAt,
        endsAt,
        timeCapExtendedAt: null,
      },
    });

    const res = await POST(req, { params });

    expect(res.status).toBe(200);
    expect(mockUpdateCallMembers).toHaveBeenCalledWith({
      update_members: [{ user_id: "cohost_1", role: "co_presenter" }],
    });
    expect(mockUpdateUserPermissions).toHaveBeenCalledWith({
      user_id: "cohost_1",
      grant_permissions: ["send-audio", "send-video", "screenshare"],
    });

    mockUpdateUserPermissions.mockClear();
    mockGetSession.mockResolvedValue({
      user: { id: "attendee_1", banned: false },
    });
    mockResolveMeetingAccess.mockResolvedValue({
      hasAccess: true,
      role: "participant",
      message: "Access granted as participant",
      reason: "granted",
      streamCallId: "slot-abc",
      appointment: {
        id: "appt-webinar-1",
        appointmentType: "WEBINAR",
        webinar: {
          webinarPlan: {
            title: "Scaling Architecture Webinar",
            expertProfile: { userId: "owner_1" },
          },
        },
      },
      occurrence: {
        id: "occ-w1",
        appointmentId: "appt-webinar-1",
        startsAt,
        endsAt,
        timeCapExtendedAt: null,
      },
    });

    const attendeeRes = await POST(req, { params });
    expect(attendeeRes.status).toBe(200);
    expect(mockUpdateCallMembers).toHaveBeenLastCalledWith({
      update_members: [{ user_id: "attendee_1", role: "viewer" }],
    });
    expect(mockUpdateUserPermissions).not.toHaveBeenCalled();
  });
});

/**
 * #1270 — the SERVER-side status gate, exercised for real.
 *
 * `resolveMeetingAccess` refused three booking states — CANCELLED, REJECTED,
 * EXPIRED — while every dashboard's Join affordance is an allowlist of
 * {APPROVED, SCHEDULED}. Everything in neither set was hidden by
 * the UI and admitted by the server: PENDING, a DRAFT webinar, and above all
 * `APPROVED_PENDING_PAYMENT` and its trial twin `AWAITING_PAYMENT`. Typing
 * /meetings/<id> walked into a booking nobody had paid for. #1272 closed that in
 * the UI only.
 *
 * The route above mocks this module, so the real one is required directly here.
 */
const { resolveMeetingAccess } = await vi.importActual<
  typeof import("../../lib/meetings/access")
>("../../lib/meetings/access");

import prismaClient from "../../lib/prisma";
import { paidParticipant } from "../../lib/booking/participants";

const db = prismaClient as unknown as {
  meeting: { findUnique: Mock };
  user: { findUnique: Mock };
  appointmentOccurrence: { findMany: Mock; findFirst: Mock };
  appointmentParticipant: { findFirst: Mock };
  collaborator: { findFirst: Mock };
  consentArtifact: { findFirst: Mock };
};

const MINUTE = 60 * 1000;

/** A booking whose session is running right now, so only status can refuse it. */
function seedAccess(
  appointment: Record<string, unknown>,
  opts: { slotEndsInMs?: number; joinerIsParticipant?: boolean } = {},
) {
  const startsAt = new Date(Date.now() - 5 * MINUTE);
  const endsAt = new Date(Date.now() + (opts.slotEndsInMs ?? 25 * MINUTE));

  // #1554 — the gate evaluates the meeting's OWN occurrence, which the
  // resolver's include already carries; no separate occurrence read.
  db.meeting.findUnique.mockResolvedValue({
    id: "ms-1",
    streamCallId: "slot-abc",
    endedAt: null,
    endedReason: null,
    occurrence: {
      id: "slot-1",
      startsAt,
      endsAt,
      isTentative: false,
      completionStatus: "SCHEDULED",
      deletedAt: null,
      appointmentId: "appt-1",
      appointment: { id: "appt-1", deletedAt: null, ...appointment },
    },
  });
  // #1554 — the roster probe: a live seat for the joiner unless the case
  // says otherwise.
  db.appointmentParticipant.findFirst.mockResolvedValue(
    opts.joinerIsParticipant === false ? null : { id: "seat-1" },
  );
  db.appointmentOccurrence.findMany.mockResolvedValue([]);
  db.appointmentOccurrence.findFirst.mockResolvedValue(null);
  db.collaborator.findFirst.mockResolvedValue(null);
  db.user.findUnique.mockResolvedValue({ expertProfile: null });
  db.consentArtifact.findFirst.mockResolvedValue({ id: "consent-1" });
}

const consultation = (status: string) => ({
  consultation: {
    status,
    consultationPlan: { expertProfileId: "cp-1", recordingEnabled: false },
  },
  mentorship: null,
  webinar: null,
  class: null,
  trial: null,
});

const trial = (status: string) => ({
  consultation: null,
  mentorship: null,
  webinar: null,
  class: null,
  trial: { expertProfileId: "cp-1", status },
});

const webinar = (status: string) => ({
  consultation: null,
  mentorship: null,
  webinar: {
    status,
    webinarPlan: {
      id: "wp-1",
      expertProfileId: "cp-1",
      recordingEnabled: false,
    },
  },
  class: null,
  trial: null,
});

describe("resolveMeetingAccess refuses a booking that is not joinable", () => {
  it("refuses a consultation whose payment has not landed", async () => {
    seedAccess(consultation("APPROVED_PENDING_PAYMENT"));

    const access = await resolveMeetingAccess("slot-abc", "user_1");

    expect(access.hasAccess).toBe(false);
    expect(access.message).toBe("This session is not confirmed yet.");
  });

  it("refuses a trial awaiting payment — the same hole, other enum", async () => {
    // AWAITING_PAYMENT used to collapse to null on the way into the check,
    // because only CANCELLED and REJECTED were mapped at all.
    seedAccess(trial("AWAITING_PAYMENT"));

    const access = await resolveMeetingAccess("slot-abc", "user_1");

    expect(access.hasAccess).toBe(false);
  });

  it("refuses a request the consultant has not accepted yet", async () => {
    seedAccess(consultation("PENDING"));

    expect((await resolveMeetingAccess("slot-abc", "user_1")).hasAccess).toBe(
      false,
    );
  });

  it("refuses an unpublished webinar", async () => {
    seedAccess(webinar("DRAFT"));

    expect((await resolveMeetingAccess("slot-abc", "user_1")).hasAccess).toBe(
      false,
    );
  });

  it("still says a cancelled booking is over rather than unconfirmed", async () => {
    seedAccess(consultation("CANCELLED"));

    const access = await resolveMeetingAccess("slot-abc", "user_1");

    expect(access.hasAccess).toBe(false);
    expect(access.message).toBe("This booking is no longer active.");
  });
});

describe("the room of an extra session follows its class or mentorship", () => {
  const NO_KIND = {
    consultation: null,
    mentorship: null,
    webinar: null,
    class: null,
    trial: null,
  };
  const PARENT = { id: "parent-1", deletedAt: null, ...NO_KIND };
  const classPlan = { id: "cp-plan", expertProfileId: "cp-1" };
  const extraOfClass = (status: string) => ({
    ...NO_KIND,
    appointmentType: "EXTRA_SESSION",
    extraOf: { ...PARENT, class: { status, classPlan } },
  });
  const extraOfMentorship = (status: string) => ({
    ...NO_KIND,
    appointmentType: "EXTRA_SESSION",
    extraOf: {
      ...PARENT,
      mentorship: { status, mentorshipPlan: { expertProfileId: "cp-1" } },
    },
  });
  const seatAsked = () =>
    db.appointmentParticipant.findFirst.mock.calls[0][0].where;
  const enter = () => resolveMeetingAccess("slot-abc", "user_1");

  it("asks for a paid seat on the class, not a copy on the extra", async () => {
    seedAccess(extraOfClass("SCHEDULED"));

    expect((await enter()).hasAccess).toBe(true);
    expect(seatAsked().appointmentId).toBe("parent-1");
    // The paid-seat rule, not the 1:1 rule that admits an unpaid hold.
    expect(seatAsked().OR).toBeDefined();
  });

  it("asks for the learner's own seat on the mentorship", async () => {
    seedAccess(extraOfMentorship("APPROVED"));

    expect((await enter()).hasAccess).toBe(true);
    expect(seatAsked().appointmentId).toBe("parent-1");
  });

  it("stays open after the class has completed", async () => {
    seedAccess(extraOfClass("COMPLETED"));
    expect((await enter()).hasAccess).toBe(true);
  });

  it("is closed when the class or mentorship is cancelled", async () => {
    seedAccess(extraOfClass("CANCELLED"));
    expect((await enter()).hasAccess).toBe(false);
    seedAccess(extraOfMentorship("CANCELLED"));
    expect((await enter()).hasAccess).toBe(false);
  });

  it("is closed to a seat whose payment is under a bank dispute", async () => {
    seedAccess(extraOfClass("SCHEDULED"));
    (bookingIsFrozen as Mock).mockResolvedValueOnce(true);

    const access = await enter();

    expect(access.hasAccess).toBe(false);
    expect(access.message).toContain("bank dispute");
    expect(bookingIsFrozen).toHaveBeenCalledWith(expect.anything(), {
      appointmentId: "parent-1",
      userId: "user_1",
    });
  });

  it("carries the class's plan, so recording and titles follow it", async () => {
    seedAccess(extraOfClass("SCHEDULED"));
    const access = await enter();
    expect(access).toMatchObject({
      appointment: { id: "appt-1", class: { classPlan } },
    });
  });
});

describe("resolveMeetingAccess still admits a live session", () => {
  it("admits a paid consultation that is under way", async () => {
    seedAccess(consultation("APPROVED"));

    const access = await resolveMeetingAccess("slot-abc", "user_1");

    expect(access.hasAccess).toBe(true);
    expect(access.role).toBe("participant");
  });

  it("admits a scheduled trial", async () => {
    seedAccess(trial("SCHEDULED"));

    expect((await resolveMeetingAccess("slot-abc", "user_1")).hasAccess).toBe(
      true,
    );
  });

  it("admits a webinar attendee through the roster probe (#1554)", async () => {
    // Group events hang the meeting off the consultant's allocation row; the
    // attendee's seat is their AppointmentParticipant row, and one existence
    // probe on it answers for a 1:1 and a 200-attendee webinar alike.
    seedAccess(webinar("SCHEDULED"), { joinerIsParticipant: true });

    expect((await resolveMeetingAccess("slot-abc", "user_1")).hasAccess).toBe(
      true,
    );
    expect(db.appointmentParticipant.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        // The fulfilled-entitlement predicate; its cases are pinned in paid-participant.test.ts.
        where: {
          appointmentId: "appt-1",
          ...paidParticipant("user_1"),
          role: { not: "COLLABORATOR" },
        },
      }),
    );
  });

  it("refuses someone whose only row is their own from a collaboration that has ended", async () => {
    seedAccess(webinar("SCHEDULED"));
    db.user.findUnique.mockResolvedValue({ expertProfile: { id: "cp-ex" } });
    // The old row is still CONFIRMED; Postgres returns it unless the gate leaves staff rows out.
    db.appointmentParticipant.findFirst.mockImplementation(
      async (args: { where: { role?: { not?: string } } }) =>
        args.where.role?.not === "COLLABORATOR" ? null : { id: "staff-row" },
    );

    const access = await resolveMeetingAccess("slot-abc", "user_1");

    expect(access.hasAccess).toBe(false);
  });

  it.each([
    ["GUEST_SPEAKER", true],
    ["TEACHING_ASSISTANT", true],
    ["TECHNICAL_SUPPORT", false],
  ])(
    "marks an accepted %s as speaking crew: %s",
    async (role, speakingCrew) => {
      seedAccess(webinar("SCHEDULED"), { joinerIsParticipant: false });
      db.user.findUnique.mockResolvedValue({
        expertProfile: { id: "cp-crew" },
      });
      db.collaborator.findFirst.mockResolvedValue({ id: "collab-1", role });

      const access = await resolveMeetingAccess("slot-abc", "user_1");

      expect(access.role).toBe("participant");
      expect("speakingCrew" in access && access.speakingCrew === true).toBe(
        speakingCrew,
      );
    },
  );

  it("keeps the live-seat probe for a 1:1, which has its own payment gate", async () => {
    seedAccess(consultation("APPROVED"));

    await resolveMeetingAccess("slot-abc", "user_1");

    expect(db.appointmentParticipant.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ["HELD", "CONFIRMED", "ATTENDED"] },
        }),
      }),
    );
  });

  // #1580 C-P1-4 — host controls reach the co-presenter only; crew joins as
  // a participant and cannot end the call for everyone.
  it("admits an accepted co-presenter as a host", async () => {
    seedAccess(webinar("SCHEDULED"), { joinerIsParticipant: false });
    db.user.findUnique.mockResolvedValue({
      expertProfile: { id: "cp-collab" },
    });
    db.collaborator.findFirst.mockResolvedValue({
      id: "collab-1",
      role: "CO_HOST",
    });

    const access = await resolveMeetingAccess("slot-abc", "user_1");

    expect(access.hasAccess).toBe(true);
    expect(access.role).toBe("host");
    expect(access).toMatchObject({ coPresenter: true });
  });

  it("admits an accepted crew collaborator as a participant, not a host", async () => {
    seedAccess(webinar("SCHEDULED"), { joinerIsParticipant: false });
    db.user.findUnique.mockResolvedValue({
      expertProfile: { id: "cp-collab" },
    });
    db.collaborator.findFirst.mockResolvedValue({
      id: "collab-1",
      role: "MODERATOR",
    });

    const access = await resolveMeetingAccess("slot-abc", "user_1");

    expect(access.hasAccess).toBe(true);
    expect(access.role).toBe("participant");
    expect(access).toMatchObject({
      collaboratorOf: { planType: "webinar", planId: expect.any(String) },
    });
  });

  it("lets a disconnected participant back into a session that just completed", async () => {
    // The completion sweeps run on a timer, and the trial one has no buffer at
    // all — so a booking can read COMPLETED while its room is still occupied.
    // That is why completed-like statuses are handed to the time gate (which
    // allows a 30-minute reconnect grace) instead of being refused outright.
    seedAccess(consultation("COMPLETED"), { slotEndsInMs: -2 * MINUTE });

    expect((await resolveMeetingAccess("slot-abc", "user_1")).hasAccess).toBe(
      true,
    );
  });

  it("closes the room once the grace after a completed session is spent", async () => {
    seedAccess(consultation("COMPLETED"), { slotEndsInMs: -45 * MINUTE });

    const access = await resolveMeetingAccess("slot-abc", "user_1");

    expect(access.hasAccess).toBe(false);
    expect(access.message).toBe("This session has ended.");
  });

  it("gates on the meeting's OWN call, not the wrapper's next one (#1554)", async () => {
    // A subscription wrapper holds many calls. This room belongs to a call
    // that ended 45 minutes ago; the wrapper's next call is live right now.
    // Evaluating "the current or next occurrence" would admit the visitor
    // into the wrong room — the gate must read the meeting's occurrence.
    seedAccess(
      {
        ...consultation("APPROVED"),
        consultation: null,
        mentorship: {
          status: "SCHEDULED",
          mentorshipPlan: {
            expertProfileId: "cp-1",
            recordingEnabled: false,
          },
        },
      },
      { slotEndsInMs: -45 * MINUTE },
    );
    db.appointmentOccurrence.findMany.mockResolvedValue([
      {
        id: "slot-live",
        startsAt: new Date(Date.now() - 5 * MINUTE),
        endsAt: new Date(Date.now() + 25 * MINUTE),
        isTentative: false,
        completionStatus: "SCHEDULED",
        appointmentId: "appt-1",
        meeting: null,
      },
    ]);

    const access = await resolveMeetingAccess("slot-abc", "user_1");

    expect(access.hasAccess).toBe(false);
    expect(access.message).toBe("This session has ended.");
    // And nothing enumerated the wrapper's other calls to decide it.
    expect(db.appointmentOccurrence.findMany).not.toHaveBeenCalled();
  });
});

describe("resolveMeetingAccess loads the meeting in one statement", () => {
  const MEETING_ID = "0193a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6b";
  const OCCURRENCE_ID = "0193a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6c";

  it("joins the call-id lookup and the meeting-id lookup", async () => {
    db.meeting.findUnique.mockResolvedValue(null);

    await resolveMeetingAccess(MEETING_ID, "user_1");

    expect(db.meeting.findUnique).toHaveBeenCalledTimes(2);
    expect(db.meeting.findUnique).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: { streamCallId: MEETING_ID },
        relationLoadStrategy: "join",
      }),
    );
    expect(db.meeting.findUnique).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { id: MEETING_ID },
        relationLoadStrategy: "join",
      }),
    );
  });

  it("joins the occurrence lookup behind a stale call link", async () => {
    db.meeting.findUnique.mockResolvedValue(null);

    await resolveMeetingAccess(`occurrence-${OCCURRENCE_ID}`, "user_1");

    expect(db.meeting.findUnique).toHaveBeenCalledTimes(2);
    expect(db.meeting.findUnique).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { appointmentOccurrenceId: OCCURRENCE_ID },
        relationLoadStrategy: "join",
      }),
    );
  });
});
