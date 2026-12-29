/**
 * @vitest-environment node
 */

/**
 * An admin's edit of another user's profile needs a fresh session and writes
 * one operator audit row; the owner's own edit needs neither.
 */

import { beforeEach, expect, it, vi } from "vitest";
const STALE = vi.hoisted(() => new Date("2020-01-01T00:00:00Z"));
const caller = vi.hoisted(() => ({
  current: {
    user: { id: "u-admin", role: "ADMIN" },
    session: { createdAt: STALE },
  },
}));
const mockUserUpdate = vi.hoisted(() =>
  vi.fn(async function () {
    return { id: "u-learner" };
  }),
);
const mockOpsCreate = vi.hoisted(() =>
  vi.fn(async function () {
    return { id: "ops-1" };
  }),
);
const mockPersist = vi.hoisted(() =>
  vi.fn(async function () {
    return { removedCertificateFiles: [] };
  }),
);
const tx = vi.hoisted(() => ({
  user: { update: mockUserUpdate },
  opsActionLog: { create: mockOpsCreate },
}));
// Profile files have their own suite (erasure-profile-files.test.ts); stubbed so no storage call is made.
vi.mock(
  "../../lib/compliance/erasure/profile-files",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/profile-files-erasure-stub")
    >("../fixtures/profile-files-erasure-stub"),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { update: (...a: unknown[]) => mockUserUpdate(...(a as [])) },
    expertProfile: { findUnique: vi.fn().mockResolvedValue(null) },
    $transaction: vi.fn(async (run: (client: typeof tx) => unknown) => run(tx)),
  },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return { session: caller.current };
  }),
}));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/data/user-details", () => ({ getUserDetails: vi.fn() }));
vi.mock("../../utils/onboarding-server", () => ({
  persistProfessionalBackground: (...a: unknown[]) => mockPersist(...(a as [])),
}));
vi.mock("../../lib/profiles/certificate-file", () => ({
  deleteRemovedCertificateFiles: vi.fn(async () => undefined),
}));
vi.mock("../../lib/compliance/erasure/scrub-user", () => ({}));
vi.mock("../../lib/novu/subscriber", () => ({}));
vi.mock("../../lib/data/public-cache", () => ({
  purgeExpertSurfaces: vi.fn(),
}));

import { NextRequest } from "next/server";
import { PATCH, PUT } from "@/app/api/user/[id]/route";

const call = (method: "PUT" | "PATCH", body: unknown) =>
  (method === "PUT" ? PUT : PATCH)(
    new NextRequest("https://x.test/api/user/u-learner", {
      method,
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "u-learner" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  caller.current = {
    user: { id: "u-admin", role: "ADMIN" },
    session: { createdAt: STALE },
  };
});

it.each(["PUT", "PATCH"] as const)(
  "refuses an admin %s of another user without a fresh session",
  async (method) => {
    const res = await call(method, { name: "Asha" });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("REAUTH_REQUIRED");
    expect(mockUserUpdate).not.toHaveBeenCalled();
    expect(mockPersist).not.toHaveBeenCalled();
    expect(mockOpsCreate).not.toHaveBeenCalled();
  },
);

it("audits a fresh admin edit in the same transaction as the write", async () => {
  caller.current.session.createdAt = new Date();
  const res = await call("PUT", { name: "Asha", city: "" });
  expect(res.status).toBe(200);
  expect(mockOpsCreate).toHaveBeenCalledWith({
    data: expect.objectContaining({
      actorUserId: "u-admin",
      surface: "users.moderate",
      action: "user.profile.update",
      targetKind: "User",
      targetId: "u-learner",
      after: { fields: ["name", "city"] },
    }),
    select: { id: true },
  });
  expect(mockUserUpdate).toHaveBeenCalled();
});

it("lets the owner edit their own profile on an old session, unaudited", async () => {
  caller.current = {
    user: { id: "u-learner", role: "LEARNER" },
    session: { createdAt: STALE },
  };
  const res = await call("PATCH", { workExperiences: [] });
  expect(res.status).toBe(200);
  expect(mockPersist).toHaveBeenCalled();
  expect(mockOpsCreate).not.toHaveBeenCalled();
});
