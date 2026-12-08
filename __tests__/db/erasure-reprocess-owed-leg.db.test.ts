/**
 * Reprocessing an erasure on real Postgres: a request whose Razorpay leg is
 * dead-lettered stays open and callable however the Novu and Stream retries go,
 * and completes once the retry sweep confirms the re-armed Razorpay leg.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { retryModerationEnforcement } from "../../scripts/cleanup/retry-moderation-enforcement";
import { seedUser } from "./seed";

jest.mock("../../lib/stream-client", () =>
  jest.requireActual("../fixtures/erasure-stream-client-stub"),
);
// Profile files have their own suite; storage is not configured here.
jest.mock("../../lib/compliance/erasure/profile-files", () =>
  jest.requireActual("../fixtures/profile-files-erasure-stub"),
);
jest.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: async () => true,
}));
jest.mock("../../lib/novu/client", () => ({
  ...jest.requireActual("../../lib/novu/client"),
  isNovuConfigured: () => true,
}));
jest.mock("../../lib/payments/core/razorpay", () => ({
  ...jest.requireActual("../../lib/payments/core/razorpay"),
  deleteRazorpayCustomerTokens: async () => 0,
  eraseRazorpayCustomerPii: async () => undefined,
}));
// The sweep's mutual exclusion is a lease the database tier need not hold.
jest.mock("../../lib/cron/with-cron-lock", () => ({
  ...jest.requireActual("../../lib/cron/with-cron-lock"),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));
const mockOperator = { id: "" };
jest.mock("../../lib/auth-helpers", () => ({
  ...jest.requireActual("../../lib/auth-helpers"),
  requireBackofficeSurface: async () => ({
    session: { user: { id: mockOperator.id } },
  }),
}));

import { POST } from "../../app/api/admin/erasure-requests/[id]/process/route";

async function seedErasedUserWithDeadRazorpayLeg() {
  const { userId } = await seedUser();
  await prisma.user.update({
    where: { id: userId },
    data: { erasedAt: new Date(), pseudonymousId: `pseudo-${randomUUID()}` },
  });
  const request = await prisma.erasureRequest.create({
    data: { userId, status: "IN_PROGRESS" },
  });
  const retrying = {
    status: "RETRY" as const,
    attempts: 2,
    nextRetryAt: new Date(),
  };
  await prisma.vendorErasureOutbox.createMany({
    data: [
      {
        erasureRequestId: request.id,
        vendor: "NOVU",
        vendorRef: userId,
        ...retrying,
      },
      {
        erasureRequestId: request.id,
        vendor: "STREAM",
        vendorRef: userId,
        ...retrying,
      },
    ],
  });
  const razorpay = await prisma.vendorErasureOutbox.create({
    data: {
      erasureRequestId: request.id,
      vendor: "RAZORPAY",
      vendorRef: userId,
      payload: { customerId: null, payoutAccounts: [] },
      status: "DEAD_LETTER",
      attempts: 6,
      lastError: "razorpay down",
      // The oldest row, so the sweep reaches it before any other suite's.
      createdAt: new Date("2000-01-01T00:00:00Z"),
    },
  });
  return { requestId: request.id, razorpayId: razorpay.id };
}

const process = (id: string) =>
  POST({} as never, { params: Promise.resolve({ id }) });

it("keeps a request with an owed Razorpay leg open across reprocessing, until the sweep confirms it", async () => {
  mockOperator.id = (await seedUser("ADMIN")).userId;
  const { requestId, razorpayId } = await seedErasedUserWithDeadRazorpayLeg();

  const first = await process(requestId);
  const second = await process(requestId);

  expect([first.status, second.status]).toEqual([202, 202]);
  const request = () =>
    prisma.erasureRequest.findUniqueOrThrow({
      where: { id: requestId },
      select: { status: true },
    });
  expect(await request()).toEqual({ status: "IN_PROGRESS" });
  expect(
    await prisma.vendorErasureOutbox.findUniqueOrThrow({
      where: { id: razorpayId },
      select: { status: true, attempts: true, nextRetryAt: true },
    }),
  ).toEqual({ status: "PENDING", attempts: 0, nextRetryAt: null });

  await retryModerationEnforcement();

  expect(await request()).toEqual({ status: "COMPLETED" });
});
