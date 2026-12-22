/**
 * Shared mock objects for Stream SDK tests
 * This centralizes mock definitions to avoid duplication and TypeScript conflicts
 */

// Prisma mock
import { vi } from "vitest";
export const createMockPrisma = () => ({
  user: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  webinar: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  class: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  consultation: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  mentorship: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  appointmentOccurrence: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  // An event channel join reads the event's appointment before writing; none means no seats to fence.
  appointment: { findUnique: vi.fn(async () => null) },
  // Collaboration reads run on every event-channel sync; default to "no co-hosts".
  collaborator: {
    findFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
    findMany: vi.fn(async () => []),
  },
  webinarPlan: { findMany: vi.fn(async () => []) },
  classPlan: { findMany: vi.fn(async () => []) },
  // Why: the Stream upsert pipeline calls `checkConsent` (lib/compliance/dpdp.ts)
  // before mirroring identity into Stream.io. Without a `consentArtifact` delegate
  // on the mock, the helper crashes with `TypeError: Cannot read properties of
  // undefined (reading 'findFirst')`. Default to a truthy artifact so existing
  // happy-path tests treat the user as consenting; tests that exercise the
  // "no consent" branch override `findFirst` to resolve `null`.
  consentArtifact: {
    findFirst: vi.fn().mockResolvedValue({ id: "consent-1" }),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    count: vi.fn().mockResolvedValue(0),
  },
});

// Stream Chat client mock for channel operations
export const createMockChannelClient = () => ({
  channel: vi.fn(),
  queryChannels: vi.fn(),
});

// Stream Chat client mock for user operations
export const createMockUserClient = () => ({
  upsertUser: vi.fn(),
  upsertUsers: vi.fn(),
});

// Channel mock object
export const createMockChannel = () => ({
  create: vi.fn().mockResolvedValue({}),
  query: vi.fn().mockResolvedValue({ members: {} }),
  addMembers: vi.fn().mockResolvedValue({}),
  // #899/F-HIGH-3 — creators attempt a channel-scoped moderator grant on the
  // post-create path; present so adoption/grant assertions can inspect calls.
  assignRoles: vi.fn().mockResolvedValue({}),
  id: "test-channel",
  type: "team",
  data: { name: "Test Channel" },
  state: { members: {} },
});

// Stream logger mock
export const createMockLogger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

// Stream cache mock for users
export const createMockUserCache = () => ({
  markUserSynced: vi.fn(),
  isUserSynced: vi.fn().mockReturnValue(false),
});

// Role mapper mock
export const createMockRoleMapper = () => ({
  mapRoleToStream: vi.fn().mockReturnValue("user"),
});

/** A transaction's `streamRevocationOutbox` delegate, for the seat intents a cancel or leave writes in its commit. */
export const createMockRevocationRetryTable = () => ({
  updateMany: vi.fn(async function () {
    return { count: 0 };
  }),
  createMany: vi.fn(async function () {
    return { count: 1 };
  }),
});
