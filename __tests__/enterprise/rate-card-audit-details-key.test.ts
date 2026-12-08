/**
 * @jest-environment node
 */

// A rate-card bump stores its audit details under the old key, so an audit
// export that spans the rename reads one key for one field. The request and the
// Prisma row use the new name.

const auditCreate = jest.fn(async (_args: unknown) => ({}));
const tx = { orgAuditLog: { create: (args: unknown) => auditCreate(args) } };
const bumpRateCard = jest.fn(async (..._args: unknown[]) => ({
  id: "rc-new",
  effectiveFrom: new Date("2026-12-09T00:00:00Z"),
}));

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
  },
}));
jest.mock("../../lib/db/serializable-retry", () => ({
  __esModule: true,
  withSerializableRetry: (fn: () => unknown) => fn(),
}));
jest.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: jest.fn(async () => ({ member: { id: "m1" } })),
}));
jest.mock("../../lib/api/organizations/rate-card", () => ({
  ...jest.requireActual("../../lib/api/organizations/rate-card"),
  bumpRateCard: (...args: unknown[]) => bumpRateCard(...args),
}));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/organizations/[orgId]/rate-cards/route";

it("writes the audit details with the stored consultantBps key and keeps expertBps on the request and the bump", async () => {
  const res = await POST(
    new NextRequest("http://x/api/organizations/org1/rate-cards", {
      method: "POST",
      body: JSON.stringify({
        platformBps: 1000,
        orgBps: 1000,
        expertBps: 8000,
      }),
    }),
    { params: Promise.resolve({ orgId: "org1" }) },
  );
  expect(res.status).toBe(201);
  expect(bumpRateCard).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      next: { platformBps: 1000, orgBps: 1000, expertBps: 8000 },
    }),
  );
  const { data } = auditCreate.mock.calls[0][0] as {
    data: { details: Record<string, unknown> };
  };
  expect(data.details.consultantBps).toBe(8000);
  expect(data.details).not.toHaveProperty("expertBps");
  expect(data.details.platformBps).toBe(1000);
});

it("refuses the old body key: the request field is expertBps", async () => {
  const res = await POST(
    new NextRequest("http://x/api/organizations/org1/rate-cards", {
      method: "POST",
      body: JSON.stringify({
        platformBps: 1000,
        orgBps: 1000,
        consultantBps: 8000,
      }),
    }),
    { params: Promise.resolve({ orgId: "org1" }) },
  );
  expect(res.status).toBe(400);
});
