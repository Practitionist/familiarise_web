/**
 * @jest-environment node
 */

/**
 * The recording-expiring notice reaches the recording-ready audience, claims
 * its bell once per recording and deadline, and claims each email per
 * recipient, so a later sweep pass stages nothing new.
 */

const claims = new Set<string>();
const mockTx = {
  idempotencyRecord: {
    createMany: jest.fn(
      async ({ data }: { data: { scope: string; key: string }[] }) => {
        const id = `${data[0].scope}|${data[0].key}`;
        if (claims.has(id)) return { count: 0 };
        claims.add(id);
        return { count: 1 };
      },
    ),
  },
};
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (tx: typeof mockTx) => unknown) => fn(mockTx),
  },
}));
const mockBell = jest.fn(async (..._a: unknown[]) => []);
jest.mock("@/lib/novu/service", () => ({
  notifyRecordingExpiring: (...a: unknown[]) => mockBell(...a),
}));
const mockEmailOnce = jest.fn(async (..._a: unknown[]) => []);
jest.mock("@/lib/email/senders/booking", () => ({
  stageDocumentAndRecordingEmailOnce: (...a: unknown[]) => mockEmailOnce(...a),
}));
jest.mock("@/lib/stream/recording-utils", () => ({
  getEventAttendeeIds: async () => ["host_1", "learner_1"],
}));
jest.mock("@/lib/novu/resolve-href", () => ({
  appointmentRecordingsHref: (_org: string | null, id: string) =>
    `https://app.test/dashboard/go/auto/appointments/${id}/recordings`,
}));

import { stageRecordingExpiringNotice } from "@/lib/stream/recording-expiry-notice";

const notice = {
  recordingId: "rec_1",
  recordingTitle: "Career review",
  deadline: new Date("2026-12-08T10:00:00Z"),
  appointment: {
    id: "apt_1",
    organizationId: null,
    webinar: null,
    class: null,
  },
};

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
  // Each email pass claims per recipient under the same keys, so the second stages nothing.
  const [args, claim] = mockEmailOnce.mock.calls[1] as [
    { kind: string; expiresOn: string },
    { scope: string; key: (userId: string) => string },
  ];
  expect(args).toMatchObject({
    kind: "RECORDING_EXPIRING",
    expiresOn: "8 Dec 2026",
  });
  expect(claim.scope).toBe("stream.recording-expiring");
  expect(claim.key("learner_1")).toBe(
    "recording-expiring:rec_1:2026-12-08:learner_1",
  );
});
