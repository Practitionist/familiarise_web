/**
 * @vitest-environment node
 */

/** The organisation's activity trail says its PAN changed and never holds the number. */

import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/auth-server", () => ({
  getSession: vi.fn(async () => null),
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return {
      org: {
        id: "org_1",
        status: "ACTIVE",
        canSponsor: false,
        dataResidencyRegion: "IN",
      },
      member: { id: "mem_1", role: "OWNER" },
    };
  }),
}));
vi.mock("@/lib/data/public-cache", () => ({ purgeOrgSurfaces: vi.fn() }));
vi.mock("@/lib/payments/tax/pan-crypto", () => ({
  encryptPAN: () => ({ encrypted: "cipher", last4: "234F" }),
}));

const auditCreate = vi.hoisted(() =>
  vi.fn(async function (_args: unknown) {
    return {};
  }),
);
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        organization: {
          findUnique: async () => ({
            slug: "acme",
            version: 1,
            canSponsor: true,
            canHost: false,
            streamRecordingRetentionDays: null,
            billingAccount: null,
          }),
          update: async () => ({ id: "org_1", slug: "acme" }),
        },
        orgAuditLog: { create: (args: unknown) => auditCreate(args) },
      }),
  },
}));

import { NextRequest } from "next/server";

import { PATCH } from "@/app/api/organizations/[orgId]/route";

const patch = (body: unknown) =>
  PATCH(
    new NextRequest("https://x.test/api/organizations/org_1", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ orgId: "org_1" }) },
  );

beforeEach(() => vi.clearAllMocks());

it("records that the PAN changed, without the number", async () => {
  const res = await patch({ pan: "ABCCE1234F", description: "About us" });

  expect(res.status).toBe(200);
  expect(auditCreate).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(auditCreate.mock.calls)).not.toContain("ABCCE1234F");
  expect(auditCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        details: { patch: { pan: "[changed]", description: "About us" } },
      }),
    }),
  );
});

it("records that the PAN was cleared", async () => {
  await patch({ pan: null });

  expect(auditCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ details: { patch: { pan: null } } }),
    }),
  );
});
