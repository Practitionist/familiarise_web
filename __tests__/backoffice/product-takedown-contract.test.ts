/**
 * @jest-environment node
 */

/**
 * The Products page's Take down button sends what the existing takedown door
 * parses: the request it builds reaches the door's write through the real
 * `withOpsAction` shell, and the confirm's minimum reason matches the door's.
 */

import { NextRequest } from "next/server";

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("@/lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
jest.mock("@/lib/api/after-safe", () => ({ scheduleAfter: jest.fn() }));
jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
}));
jest.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "op-1", role: "STAFF" } },
  }),
}));

const mockTakeDown = jest.fn();
const mockAudit = jest.fn();
jest.mock("@/lib/prisma", () => {
  const tx = {
    digitalProduct: {
      updateMany: (args: unknown) => mockTakeDown(args),
      count: async () => 1,
      findUniqueOrThrow: async () => ({
        consultantProfileId: "cp-1",
        slug: "guide",
      }),
    },
    digitalProductReport: { updateMany: async () => ({ count: 1 }) },
    opsActionLog: {
      create: async (args: unknown) => {
        mockAudit(args);
        return { id: "ops-1" };
      },
    },
  };
  return {
    __esModule: true,
    default: {
      $transaction: (run: (t: unknown) => Promise<unknown>) => run(tx),
    },
  };
});

import { POST } from "@/app/api/admin/digital-products/[id]/takedown/route";
import { productTakedownRequest } from "@/lib/backoffice/product-takedown";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";

const send = (url: string, body: unknown) =>
  POST(
    new NextRequest(`https://x.test${url}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "dp-1" }) },
  );

it("builds the door's path and a body the door parses and acts on", async () => {
  mockTakeDown.mockResolvedValue({ count: 1 });
  const { url, body } = productTakedownRequest(
    "dp-1",
    "  Sells pirated notes  ",
  );
  expect(url).toBe("/api/admin/digital-products/dp-1/takedown");
  expect(body).toEqual({ reason: "Sells pirated notes" });

  const res = await send(url, body);
  expect(res.status).toBe(200);
  expect(mockTakeDown).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: "dp-1", takenDownAt: null },
      data: expect.objectContaining({ takedownReason: "Sells pirated notes" }),
    }),
  );
  expect(mockAudit).toHaveBeenCalledWith({
    data: expect.objectContaining({
      surface: "moderation.manage",
      action: "digitalProduct.takedown",
      reason: "Sells pirated notes",
    }),
    select: { id: true },
  });
});

it("refuses a reason shorter than the confirm allows, so the two minimums agree", async () => {
  // ConfirmDialog keeps Confirm disabled below 5 characters, its default.
  expect(opsReasonSchema.safeParse("abcd").success).toBe(false);
  expect(opsReasonSchema.safeParse("abcde").success).toBe(true);
  const { url, body } = productTakedownRequest("dp-1", "bad");
  const res = await send(url, body);
  expect(res.status).toBe(400);
  expect(mockTakeDown).not.toHaveBeenCalled();
});

it("encodes an id so it cannot leave the door's path", () => {
  expect(productTakedownRequest("a/../b", "Because of reports").url).toBe(
    "/api/admin/digital-products/a%2F..%2Fb/takedown",
  );
});
