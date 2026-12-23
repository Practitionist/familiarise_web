/**
 * Shared `lib/auth-helpers`, `lib/auth-server`, `lib/rate-limit`, Sentry and
 * observability-report doubles for the join-loading recording tests. The
 * caller and session live in `mockAuthState` so each test file's
 * `jest.mock` call stays a one-line `requireActual` of the matching export.
 */

import { vi } from "vitest";
import { NextResponse } from "next/server";

export type MockCaller = {
  id: string;
  role: string;
  expertProfileId?: string;
  learnerProfileId?: string;
};

export const mockAuthState: {
  caller: MockCaller | undefined;
  sessionUser: MockCaller | null;
} = { caller: undefined, sessionUser: null };

export const routeAuthModule = {
  __esModule: true,
  requireApiAuth: vi.fn(async function () {
    return {
      session: { user: mockAuthState.caller },
    };
  }),
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: { user: mockAuthState.caller },
    };
  }),
  requireOrgAccess: vi.fn(async function () {
    return {
      member: { id: "m1", role: "ADMIN", organizationId: "org1", userId: "u1" },
      org: { id: "org1", canSponsor: true, status: "ACTIVE" },
      error: undefined,
    };
  }),
  isPrivileged: (role: string) => role === "ADMIN" || role === "STAFF",
  checkOwnership: (
    session: { user: MockCaller },
    resourceOwnerId: string | null | undefined,
    profileType: "consultant" | "consultee" | "staff" | "admin",
  ) => {
    if (!resourceOwnerId) return false;
    const key = {
      consultant: "expertProfileId",
      consultee: "learnerProfileId",
      staff: "staffProfileId",
      admin: "adminProfileId",
    }[profileType] as keyof MockCaller;
    return session.user[key] === resourceOwnerId;
  },
  forbiddenResponse: (error: string) =>
    NextResponse.json({ error }, { status: 403 }),
};

export const authServerModule = {
  getSession: vi.fn(async () =>
    mockAuthState.sessionUser ? { user: mockAuthState.sessionUser } : null,
  ),
};

export const rateLimitModule = {
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  calendarLimiter: {},
  eventMutationLimiter: {},
  moneyOpsLimiter: {},
  participantReadLimiter: {},
  meetingControlLimiter: {},
  spamLimiter: {},
  getClientIp: () => "203.0.113.7",
};

export const sentryModule = {
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  getCurrentScope: () => ({ captureMessage: vi.fn() }),
  getClient: () => null,
};

export const reportModule = {
  reportSentryError: vi.fn(),
};
