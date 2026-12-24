/**
 * @vitest-environment node
 */

/**
 * The recording-expiring notice rings those of the recording-ready audience the
 * playback rule still lets watch, emails only the host, claims its bell once per recording and deadline, and claims
 * each email per recipient, so a later sweep pass stages nothing new.
 */

import { beforeEach, expect, it, vi } from "vitest";
const claims = vi.hoisted(() => new Set<string>());
const mockTx = vi.hoisted(() => ({
  idempotencyRecord: {
    createMany: vi.fn(
      async ({ data }: { data: { scope: string; key: string }[] }) => {
        const id = `${data[0].scope}|${data[0].key}`;
        if (claims.has(id)) return { count: 0 };
        claims.add(id);
        return { count: 1 };
      },
    ),
  },
}));
const mockHostRows = vi.hoisted(() =>
  vi.fn(async (_args: unknown) => [{ userId: "host_1" }]),
);
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (tx: typeof mockTx) => unknown) => fn(mockTx),
    appointmentParticipant: {
      findMany: (args: unknown) => mockHostRows(args),
    },
  },
}));
const mockBell = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => []));
vi.mock("@/lib/novu/service", () => ({
  notifyRecordingExpiring: (...a: unknown[]) => mockBell(...a),
}));
const mockEmailOnce = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => []));
vi.mock("@/lib/email/senders/booking", () => ({
  stageDocumentAndRecordingEmailOnce: (...a: unknown[]) => mockEmailOnce(...a),
}));
const mockAttendees = vi.hoisted(() =>
  vi.fn(async (_a: unknown) => ["host_1", "learner_1"]),
);
vi.mock("@/lib/stream/recording-utils", () => ({
  getEventAttendeeIds: (a: unknown) => mockAttendees(a),
}));
/** The playback route's rule; every attendee may play unless a test says otherwise. */
const mockPlayback = vi.hoisted(() =>
  vi.fn(
    async (_userId: string, _target: unknown) =>
      ({ allowed: true }) as { allowed: boolean; code?: string },
  ),
);
vi.mock("@/lib/stream/recording-slots", () => ({
  viewerPlaybackAccess: (userId: string, target: unknown) =>
    mockPlayback(userId, target),
}));
vi.mock("@/lib/novu/resolve-href", () => ({
  appointmentRecordingsHref: (id: string) =>
    `https://app.test/dashboard/go/auto/appointments/${id}/recordings`,
}));

import { stageRecordingExpiringNotice } from "@/lib/stream/recording-expiry-notice";

const notice = {
  recordingId: "rec_1",
  recordingTitle: "Career review",
  deadline: new Date("2026-12-08T10:00:00Z"),
  ordinal: 2,
  appointment: {
    id: "apt_1",
    organizationId: null,
    webinar: null,
    class: null,
  },
};

beforeEach(() => {
  claims.clear();
});

it("stages one bell per recording and deadline, however often the sweep passes it", async () => {
  await expect(stageRecordingExpiringNotice(notice)).resolves.toBe(2);
  await stageRecordingExpiringNotice(notice);

  expect(mockBell).toHaveBeenCalledTimes(1);
  expect(mockBell).toHaveBeenCalledWith(
    ["host_1", "learner_1"],
    expect.objectContaining({
      recordingTitle: "Career review",
      expiresOn: "8 Dec 2026",
      scope: "personal",
    }),
    "recording.expiring:rec_1:2026-12-08",
    expect.objectContaining({ tx: mockTx }),
  );
  // The host gets the email; the learner gets the bell only.
  const [args, claim] = mockEmailOnce.mock.calls[1] as [
    { kind: string; expiresOn: string; userIds: string[] },
    { scope: string; key: (userId: string) => string },
  ];
  expect(args).toMatchObject({
    kind: "RECORDING_EXPIRING",
    expiresOn: "8 Dec 2026",
    userIds: ["host_1"],
  });
  expect(mockHostRows).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        appointmentId: "apt_1",
        userId: { in: ["host_1", "learner_1"] },
        role: "EXPERT",
      }),
    }),
  );
  expect(claim.scope).toBe("stream.recording-expiring");
  expect(claim.key("host_1")).toBe(
    "recording-expiring:rec_1:2026-12-08:host_1",
  );
});

it("rings only attendees the playback rule lets watch, asking it about this recording's session", async () => {
  mockAttendees.mockResolvedValueOnce(["host_1", "learner_1", "late_1"]);
  mockPlayback.mockImplementation(async (userId) =>
    userId === "late_1"
      ? { allowed: false, code: "LATE_JOIN_HIDDEN" }
      : { allowed: true },
  );

  await expect(stageRecordingExpiringNotice(notice)).resolves.toBe(2);

  expect(mockPlayback).toHaveBeenCalledWith("late_1", {
    id: "rec_1",
    appointmentId: "apt_1",
    ordinal: 2,
    expired: false,
  });
  expect(mockBell).toHaveBeenCalledWith(
    ["host_1", "learner_1"],
    expect.anything(),
    "recording.expiring:rec_1:2026-12-08",
    expect.anything(),
  );
});

it("stages nothing when nobody may still watch", async () => {
  mockPlayback.mockResolvedValue({ allowed: false, code: "FORBIDDEN" });

  await expect(stageRecordingExpiringNotice(notice)).resolves.toBe(0);

  expect(mockBell).not.toHaveBeenCalled();
  expect(mockEmailOnce).not.toHaveBeenCalled();
});
