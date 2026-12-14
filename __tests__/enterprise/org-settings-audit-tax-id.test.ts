/**
 * @jest-environment node
 */

/** The organisation's activity trail says its PAN changed and never holds the number. */

jest.mock("@sentry/nextjs", () => ({
  captureException: jest.fn(),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("@/lib/auth-server", () => ({
  getSession: jest.fn(async () => null),
}));
jest.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: jest.fn(async () => ({
    org: {
      id: "org_1",
      status: "ACTIVE",
      canSponsor: false,
      dataResidencyRegion: "IN",
    },
    member: { id: "mem_1", role: "OWNER" },
  })),
}));
jest.mock("@/lib/data/public-cache", () => ({ purgeOrgSurfaces: jest.fn() }));
jest.mock("@/lib/payments/tax/pan-crypto", () => ({
  encryptPAN: () => ({ encrypted: "cipher", last4: "234F" }),
}));

const auditCreate = jest.fn(async (_args: unknown) => ({}));
jest.mock("@/lib/prisma", () => ({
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

beforeEach(() => jest.clearAllMocks());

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
