/** @vitest-environment node */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: vi.fn(),
}));
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  spamLimiter: { id: "spam" },
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock("../../lib/support/case-service", async () => ({
  ...(await vi.importActual<typeof import("../../lib/support/case-service")>(
    "../../lib/support/case-service",
  )),
  createOrReuseSupportCase: vi.fn(async function () {
    return {
      supportCase: { id: "case-1" },
      reused: false,
      dedupeReason: null,
    };
  }),
  readSupportCaseForViewer: vi.fn(async function () {
    return { id: "case-1" };
  }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    orgMembership: { findFirst: vi.fn(), findMany: vi.fn(async () => []) },
    appointment: { findUnique: vi.fn() },
    payment: { findFirst: vi.fn() },
  },
}));

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { requireApiAuth } from "../../lib/auth-helpers";
import { applyRateLimit } from "../../lib/rate-limit";
import { createOrReuseSupportCase } from "../../lib/support/case-service";
import { POST } from "../../app/api/support/cases/route";

const db = prisma as unknown as {
  orgMembership: { findFirst: Mock };
  appointment: { findUnique: Mock };
};

const signIn = (id: string, role = "LEARNER") =>
  vi
    .mocked(requireApiAuth, { deep: true })
    .mockResolvedValue({ session: { user: { id, role } } } as never);

const post = (body: Record<string, unknown>) =>
  POST(
    new NextRequest("https://test/api/support/cases", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Session problem",
        description: "The session did not happen",
        category: "NO_SHOW",
        ...body,
      }),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  db.orgMembership.findFirst.mockImplementation(
    async ({ where }: { where: { userId: string } }) =>
      where.userId === "operator"
        ? { id: "m-op", role: "OWNER" }
        : { id: "m-member", role: "LEARNER" },
  );
});

describe("filing a case on behalf of an organization member", () => {
  it("refuses a member's private booking that the organization does not own", async () => {
    signIn("operator");
    db.appointment.findUnique.mockResolvedValue({
      id: "appt-private",
      organizationId: null,
      participants: [{ userId: "member", organizationId: null }],
      payments: [{ userId: "member" }],
    });

    const response = await post({
      requesterUserId: "member",
      organizationId: "org-1",
      appointmentId: "appt-private",
    });

    expect(response.status).toBe(403);
    expect(createOrReuseSupportCase).not.toHaveBeenCalled();
  });

  it("files an organization booking as an organization-owned case", async () => {
    signIn("operator");
    db.appointment.findUnique.mockResolvedValue({
      id: "appt-org",
      organizationId: "org-1",
      participants: [{ userId: "member", organizationId: "org-1" }],
      payments: [],
    });

    const response = await post({
      requesterUserId: "member",
      organizationId: "org-1",
      appointmentId: "appt-org",
    });

    expect(response.status).toBe(201);
    expect(createOrReuseSupportCase).toHaveBeenCalledWith(
      expect.objectContaining({
        ownershipScope: "ORG_OPERATIONS",
        requesterUserId: "member",
        submitterUserId: "operator",
      }),
    );
  });
});

describe("intake validation and limits", () => {
  it("rejects a free-text category from a client", async () => {
    signIn("member");
    const response = await post({ category: "Anything I like" });
    expect(response.status).toBe(400);
    expect(createOrReuseSupportCase).not.toHaveBeenCalled();
  });

  it.each([
    ["098765 43210", "+919876543210"],
    ["011 2345 6789", "+911123456789"],
    ["00 44 20 7946 0958", "+442079460958"],
    ["+44 (0)20 7946 0958", "+442079460958"],
  ])("files the callback number %s as %s", async (typed, stored) => {
    signIn("member");
    const response = await post({ callbackPhone: typed });
    expect(response.status).toBe(201);
    expect(createOrReuseSupportCase).toHaveBeenCalledWith(
      expect.objectContaining({ callbackPhone: stored }),
    );
  });

  it("does not spend the hourly spam budget of an operator who manages tickets", async () => {
    signIn("staff-1", "STAFF");
    await post({ requesterUserId: "member" });
    expect(applyRateLimit).not.toHaveBeenCalled();
  });

  it("keeps the spam budget for customers", async () => {
    signIn("member");
    await post({});
    expect(applyRateLimit).toHaveBeenCalledWith(
      { id: "spam" },
      "support-cases:member",
    );
  });
});
