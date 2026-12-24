/**
 * @vitest-environment node
 */

// A rate-card bump stores its audit details under the old key, so an audit
// export that spans the rename reads one key for one field. The request and the
// Prisma row use the new name.

import { expect, it, vi } from "vitest";
const auditCreate = vi.hoisted(() =>
  vi.fn(async function (_args: unknown) {
    return {};
  }),
);
const tx = vi.hoisted(() => ({
  orgAuditLog: { create: (args: unknown) => auditCreate(args) },
}));
const bumpRateCard = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {
      id: "rc-new",
      effectiveFrom: new Date("2026-12-09T00:00:00Z"),
    };
  }),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
  },
}));
vi.mock("../../lib/db/serializable-retry", () => ({
  __esModule: true,
  withSerializableRetry: (fn: () => unknown) => fn(),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return { member: { id: "m1" } };
  }),
}));
vi.mock("../../lib/api/organizations/rate-card", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/api/organizations/rate-card")
  >("../../lib/api/organizations/rate-card")),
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
