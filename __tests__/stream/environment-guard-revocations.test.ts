/**
 * @jest-environment node
 */

/**
 * The production-key refusal reaches the revocation doors as "Stream not
 * configured", so every owed revocation stays owed instead of settling.
 */
import { PRODUCTION_STREAM_API_KEY } from "@/lib/stream/environment-guard";

const mockGuardChatGetInstance = jest.fn();
const mockGuardVideoClient = jest.fn();
const mockGuardPrisma = {
  appointment: { findUnique: jest.fn() },
  appointmentParticipant: { findMany: jest.fn() },
  meeting: { findMany: jest.fn(), findFirst: jest.fn() },
  payment: { findUnique: jest.fn() },
  streamRevocationOutbox: {
    findMany: jest.fn(),
    updateMany: jest.fn(),
    upsert: jest.fn(),
  },
};

jest.mock("stream-chat", () => ({
  StreamChat: { getInstance: mockGuardChatGetInstance },
}));
jest.mock("@stream-io/node-sdk", () => ({
  StreamClient: mockGuardVideoClient,
}));
jest.mock("../../lib/redis", () => ({
  createCircuitBreaker:
    () =>
    <T>(fn: () => Promise<T>) =>
      fn(),
}));
jest.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: jest.fn(() => false),
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: mockGuardPrisma,
}));

const HOST_KEYS = [
  "NEXT_PUBLIC_STREAM_API_KEY",
  "STREAM_API_SECRET",
  "NETLIFY",
  "CONTEXT",
  "VERCEL",
  "NEXT_PUBLIC_SENTRY_ENVIRONMENT",
] as const;
const saved = Object.fromEntries(HOST_KEYS.map((k) => [k, process.env[k]]));

beforeEach(() => {
  jest.resetModules();
  for (const key of HOST_KEYS) delete process.env[key];
  Object.assign(process.env, {
    NEXT_PUBLIC_STREAM_API_KEY: PRODUCTION_STREAM_API_KEY,
    STREAM_API_SECRET: "secret",
    CONTEXT: "deploy-preview",
    NEXT_PUBLIC_SENTRY_ENVIRONMENT: "production",
  });
});

afterEach(() => {
  for (const key of HOST_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  jest.clearAllMocks();
});

const seatRow = {
  kind: "SEAT_ACCESS_REVOKE" as const,
  userId: "attendee-1",
  planId: "appt-1",
  planType: null,
  counterpartUserId: null,
  createdAt: new Date(),
};

it("a sweep redrive of a seat, refund, conduct-block or org row returns STREAM_UNCONFIGURED, so the row stays owed", async () => {
  const { redriveAccessRevocation, STREAM_UNCONFIGURED } =
    await import("@/lib/stream/access-revocation");
  for (const row of [
    seatRow,
    { ...seatRow, kind: "REFUND_ACCESS_REVOKE" as const, planId: "refund-1" },
    { ...seatRow, kind: "CONDUCT_CALL_BLOCK" as const },
    { ...seatRow, kind: "ORG_REVOKE" as const, planId: "org-1" },
  ]) {
    await expect(redriveAccessRevocation(row)).resolves.toBe(
      STREAM_UNCONFIGURED,
    );
  }
  expect(mockGuardChatGetInstance).not.toHaveBeenCalled();
  expect(mockGuardVideoClient).not.toHaveBeenCalled();
});

it("an org member removal reports its Stream revocation incomplete, so ORG_REVOKE is queued", async () => {
  const { revokeMemberStreamAccess } =
    await import("@/lib/stream/org-access-revocation");
  await expect(
    revokeMemberStreamAccess({ orgId: "org-1", userId: "member-1" }),
  ).resolves.toMatchObject({ complete: false, tokenRevoked: false });
  expect(mockGuardChatGetInstance).not.toHaveBeenCalled();
});
