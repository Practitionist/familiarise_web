/** @vitest-environment node */
/** A room whose Stream call does not exist has nothing to block; a genuine failure is recorded on the intent. */

import { beforeEach, expect, it, vi } from "vitest";
const notFound = vi.hoisted(
  () => () => Object.assign(new Error("call not found"), { status: 404 }),
);
const mockCall = vi.hoisted(() => ({
  kickUser: vi.fn(async (_req: unknown): Promise<unknown> => {
    throw notFound();
  }),
  blockUser: vi.fn(async (_req: unknown): Promise<unknown> => {
    throw notFound();
  }),
  unblockUser: vi.fn(async function () {
    return {};
  }),
}));
const mockRetry = vi.hoisted(() => ({
  findFirst: vi.fn(async () => null),
  updateMany: vi.fn(async function (_args: unknown) {
    return { count: 1 };
  }),
  createMany: vi.fn(async function () {
    return { count: 1 };
  }),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    meeting: {
      findMany: vi.fn(async () => [{ id: "m-1", streamCallId: "call-1" }]),
    },
    get streamRevocationOutbox() {
      return mockRetry;
    },
  },
}));
vi.mock("@/lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("@/lib/stream-client")>(
    "@/lib/stream-client",
  )),
  isStreamConfigured: () => true,
  getStreamVideoClient: () => ({ video: { call: () => mockCall } }),
}));
vi.mock("@/lib/support/conduct-removal-state", () => ({
  conductRemovalStands: vi.fn(async () => true),
}));

import { driveConductCallBlock } from "@/lib/stream/conduct-call-block";
import { syncConductCallBlock } from "@/lib/stream/access-revocation";

beforeEach(() => vi.clearAllMocks());

it("settles a room whose Stream call does not exist", async () => {
  await expect(
    driveConductCallBlock(
      "appt-1",
      "u-1",
      Date.now() + 5_000,
      async () => undefined,
    ),
  ).resolves.toBeNull();
});

it("records the attempt and the error on the intent when a block genuinely fails", async () => {
  mockCall.kickUser.mockRejectedValueOnce(
    Object.assign(new Error("Stream is down"), { status: 500 }),
  );
  const generation = new Date();
  await syncConductCallBlock("appt-1", "u-1", generation);
  expect(mockRetry.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        kind: "CONDUCT_CALL_BLOCK",
        nextRetryAt: generation,
      }),
      data: expect.objectContaining({
        status: "RETRY",
        attempts: { increment: 1 },
        lastError: "call block failed",
      }),
    }),
  );
});
