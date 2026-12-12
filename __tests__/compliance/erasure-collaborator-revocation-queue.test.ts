/**
 * @jest-environment node
 */

// The access an erased co-host held is always recorded in the transaction that
// ends the collaboration: in the erasure request's outbox when one is being
// processed, and as the ordinary collaborator intent otherwise.

type RetryRow = {
  kind?: string;
  erasureRequestId?: string;
  planId: string;
  status: string;
};
/** The `StreamRevocationOutbox` table, shared by the transaction and the client. */
let retryRows: RetryRow[] = [];
const mockRetryTable = {
  createMany: jest.fn(async (args: unknown) => {
    const { data } = args as { data: Omit<RetryRow, "status">[] };
    retryRows.push(...data.map((row) => ({ ...row, status: "PENDING" })));
    return { count: data.length };
  }),
  updateMany: jest.fn(async (args: unknown) => {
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
  update: jest.fn(async () => ({})),
};
const mockDrive = jest.fn();

import "../fixtures/erasure-side-legs-free";
import "../fixtures/erasure-outbound-free";

jest.mock("@/lib/collaborators/notifications", () => ({
  stageCollaboratorNotifications: jest.fn(async () => ({})),
  sendOwedCohostEmails: jest.fn(async () => undefined),
}));
jest.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: jest.fn(async () => []),
  purgeErasedCreatorFiles: jest.fn(async () => []),
}));
const mockClient = {
  $queryRaw: jest.fn(async () => [{ ready: true }]),
  $executeRaw: jest.fn(),
  // The ended row is no longer on the team, so the drive goes ahead.
  collaborator: { findFirst: jest.fn(async () => null) },
  streamRevocationOutbox: mockRetryTable,
};
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockClient;
  },
}));
jest.mock("../../lib/stream/collaborator-access", () => ({
  driveCollaboratorRevocation: (...args: unknown[]) => mockDrive(...args),
}));
jest.mock("../../lib/stream/event-channel-service", () => ({}));
jest.mock("../../lib/stream/dm-eligibility", () => ({}));
jest.mock("../../lib/stream/conduct-call-block", () => ({}));
jest.mock("../../lib/stream-client", () =>
  jest.requireActual("../fixtures/erasure-stream-client-stub"),
);

import { scrubUser } from "@/lib/compliance/erasure/scrub-user";
import { supportScrubModels } from "../fixtures/support-erasure-models";
import {
  endedCollaboratorModel,
  erasureClient,
  quietBookingModels,
} from "../fixtures/erasure-scrub-models";

const none = () => jest.fn(async () => ({ count: 0 }));
const mockRequest = jest.fn();
const tx = {
  ...supportScrubModels(),
  ...quietBookingModels(),
  user: { update: jest.fn(async () => ({})) },
  // The scrub re-reads the user's bookings on its own transaction: none hosted, none held.
  expertProfile: {
    updateMany: none(),
    findUnique: jest.fn(async () => ({ userId: "u1" })),
    findFirst: jest.fn(async () => null),
  },
  collaborator: endedCollaboratorModel(),
  session: { findMany: jest.fn(async () => []), deleteMany: none() },
  sessionAccessLog: { updateMany: none() },
  $queryRaw: jest.fn(async () => [{ ready: true }]),
  account: { deleteMany: none() },
  passkey: { deleteMany: none() },
  erasureRequest: { updateManyAndReturn: mockRequest },
  streamRevocationOutbox: mockRetryTable,
};
const db = erasureClient(tx, mockRetryTable);

beforeEach(() => {
  jest.clearAllMocks();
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
      ["er-1", "principal:u1"],
    ]);
    expect(retryRows.some((row) => row.kind === "COLLAB_REVOKE")).toBe(false);
  });
});
