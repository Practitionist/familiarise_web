/**
 * @vitest-environment node
 */

// The access an erased co-host held is always recorded in the transaction that
// ends the collaboration: in the erasure request's outbox when one is being
// processed, and as the ordinary collaborator intent otherwise.

import { beforeEach, describe, expect, it, vi } from "vitest";
type RetryRow = {
  kind?: string;
  erasureRequestId?: string;
  planId: string;
  status: string;
};
/** The `StreamRevocationOutbox` table, shared by the transaction and the client. */
let retryRows: RetryRow[] = vi.hoisted(() => []);
const mockRetryTable = vi.hoisted(() => ({
  createMany: vi.fn(async (args: unknown) => {
    const { data } = args as { data: Omit<RetryRow, "status">[] };
    retryRows.push(...data.map((row) => ({ ...row, status: "PENDING" })));
    return { count: data.length };
  }),
  updateMany: vi.fn(async (args: unknown) => {
    const { where, data } = args as {
      where: { kind?: string; planId?: string };
      data: { status: string };
    };
    if (data.status !== "SENT") return { count: 0 };
    const settled = retryRows.filter(
      (row) => row.kind === where.kind && row.planId === where.planId,
    );
    for (const row of settled) row.status = "SENT";
    return { count: settled.length };
  }),
  update: vi.fn(async function () {
    return {};
  }),
}));
const mockDrive = vi.hoisted(() => vi.fn());

import "../fixtures/erasure-side-legs-free";
import "../fixtures/erasure-outbound-free";

vi.mock("@/lib/collaborators/notifications", () => ({
  stageCollaboratorNotifications: vi.fn(async function () {
    return {};
  }),
  sendOwedCohostEmails: vi.fn(async () => undefined),
}));
vi.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: vi.fn(async () => []),
  purgeErasedCreatorFiles: vi.fn(async () => []),
}));
const mockClient = vi.hoisted(() => ({
  $queryRaw: vi.fn(async () => [{ ready: true }]),
  $executeRaw: vi.fn(),
  // The ended row is no longer on the team, so the drive goes ahead.
  collaborator: { findFirst: vi.fn(async () => null) },
  streamRevocationOutbox: mockRetryTable,
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockClient;
  },
}));
vi.mock("../../lib/stream/collaborator-access", () => ({
  driveCollaboratorRevocation: (...args: unknown[]) => mockDrive(...args),
}));
vi.mock("../../lib/stream/event-channel-service", () => ({}));
vi.mock("../../lib/stream/dm-eligibility", () => ({}));
vi.mock("../../lib/stream/conduct-call-block", () => ({}));
vi.mock(
  "../../lib/stream-client",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/erasure-stream-client-stub")
    >("../fixtures/erasure-stream-client-stub"),
);

import { scrubUser } from "@/lib/compliance/erasure/scrub-user";
import { supportScrubModels } from "../fixtures/support-erasure-models";
import {
  endedCollaboratorModel,
  erasureClient,
  lockReads,
  quietBookingModels,
} from "../fixtures/erasure-scrub-models";

const none = () =>
  vi.fn(async function () {
    return { count: 0 };
  });
const mockRequest = vi.fn();
const tx = {
  ...supportScrubModels(),
  ...quietBookingModels(),
  user: {
    update: vi.fn(async function () {
      return {};
    }),
  },
  // The scrub re-reads the user's bookings on its own transaction: none hosted, none held.
  expertProfile: {
    updateMany: none(),
    findUnique: vi.fn(async function () {
      return { userId: "u1" };
    }),
    findFirst: vi.fn(async () => null),
  },
  collaborator: endedCollaboratorModel(),
  session: { findMany: vi.fn(async () => []), deleteMany: none() },
  sessionAccessLog: { updateMany: none() },
  $queryRaw: lockReads(),
  account: { deleteMany: none() },
  passkey: { deleteMany: none() },
  verification: { deleteMany: none() },
  erasureRequest: { updateManyAndReturn: mockRequest },
  streamRevocationOutbox: mockRetryTable,
};
const db = erasureClient(tx, mockRetryTable);

beforeEach(() => {
  vi.clearAllMocks();
  retryRows = [];
  mockDrive.mockResolvedValue("1 of 2 event channels not left");
});

describe("the revocation an erased co-host leaves owed", () => {
  it("is the collaborator intent, still owed after a failed attempt, when no erasure request is being processed", async () => {
    mockRequest.mockResolvedValue([]);

    await scrubUser(db as never, "u1");

    expect(retryRows).toEqual([
      expect.objectContaining({
        kind: "COLLAB_REVOKE",
        userId: "u1",
        planId: "wp-1",
        planType: "WEBINAR",
        status: "PENDING",
      }),
    ]);
    expect(mockDrive).toHaveBeenCalledTimes(1);
  });

  it("is the erasure request's outbox row alone when a request is being processed", async () => {
    mockRequest.mockResolvedValue([{ id: "er-1" }]);

    await scrubUser(db as never, "u1");

    expect(retryRows.map((row) => [row.erasureRequestId, row.planId])).toEqual([
      ["er-1", "wp-1"],
    ]);
    expect(retryRows.some((row) => row.kind === "COLLAB_REVOKE")).toBe(false);
  });
});
