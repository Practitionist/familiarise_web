/**
 * Reprocessing an erasure on real Postgres: a request stays open and callable
 * while any step is owed (a dead-lettered Razorpay leg, an unconfirmed file
 * deletion, a Stream revocation), and completes once every step is confirmed.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { retryModerationEnforcement } from "../../scripts/cleanup/retry-moderation-enforcement";
import { eraseRequest } from "../fixtures/erasure-door";
import { seedUser } from "./seed";

vi.mock(
  "../../lib/stream-client",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/erasure-stream-client-stub")
    >("../fixtures/erasure-stream-client-stub"),
);
// Profile files have their own suite; here they only confirm or refuse the delete.
const mockProfileFiles = vi.hoisted(() => ({
  failures: [] as string[],
  /** Replaces the answer for one call, as a slow attempt that others overtake. */
  once: null as null | (() => Promise<string[]>),
}));
vi.mock("../../lib/compliance/erasure/profile-files", async () => ({
  ...(await vi.importActual<
    typeof import("../fixtures/profile-files-erasure-stub")
  >("../fixtures/profile-files-erasure-stub")),
  retryProfileFiles: async () => {
    const once = mockProfileFiles.once;
    mockProfileFiles.once = null;
    return once ? once() : mockProfileFiles.failures;
  },
}));
vi.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: async () => true,
}));
vi.mock("../../lib/novu/client", async () => ({
  ...(await vi.importActual<typeof import("../../lib/novu/client")>(
    "../../lib/novu/client",
  )),
  isNovuConfigured: () => true,
}));
vi.mock("../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<typeof import("../../lib/payments/core/razorpay")>(
    "../../lib/payments/core/razorpay",
  )),
  deleteRazorpayCustomerTokens: async () => 0,
  eraseRazorpayCustomerPii: async () => undefined,
}));
// The sweep's mutual exclusion is a lease the database tier need not hold.
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));
const mockOperator = vi.hoisted(() => ({ id: "" }));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: mockOperator.id, role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));

import { POST } from "../../app/api/admin/erasure-requests/[id]/process/route";

/** Erased long enough ago that a clean file pass settles at once (erasure-late-writers covers the wait). */
const longErased = () => new Date(Date.now() - 24 * 60 * 60 * 1000);

async function seedErasedUserWithDeadRazorpayLeg() {
  const { userId } = await seedUser();
  await prisma.user.update({
    where: { id: userId },
    data: { erasedAt: longErased(), pseudonymousId: `pseudo-${randomUUID()}` },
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
  POST(eraseRequest(id), { params: Promise.resolve({ id }) });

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

const requestStatus = (id: string) =>
  prisma.erasureRequest
    .findUniqueOrThrow({ where: { id }, select: { status: true } })
    .then((row) => row.status);

it("keeps a request open while a stored-file deletion is unconfirmed, though the sweep settles the Razorpay leg", async () => {
  mockOperator.id = (await seedUser("ADMIN")).userId;
  const { requestId } = await seedErasedUserWithDeadRazorpayLeg();
  mockProfileFiles.failures = [
    "profile_files:profile-images: objects not confirmed deleted — re-run required",
  ];
  try {
    expect((await process(requestId)).status).toBe(202);
    await retryModerationEnforcement();
    expect(await requestStatus(requestId)).toBe("IN_PROGRESS");
    expect((await process(requestId)).status).toBe(202);

    mockProfileFiles.failures = [];
    expect((await process(requestId)).status).toBe(200);
    expect(await requestStatus(requestId)).toBe("COMPLETED");
  } finally {
    mockProfileFiles.failures = [];
  }
});

it("names an owed Stream revocation in the 202 when every vendor step is confirmed", async () => {
  mockOperator.id = (await seedUser("ADMIN")).userId;
  const { userId } = await seedUser();
  await prisma.user.update({
    where: { id: userId },
    data: { erasedAt: longErased(), pseudonymousId: `pseudo-${randomUUID()}` },
  });
  const request = await prisma.erasureRequest.create({
    data: { userId, status: "IN_PROGRESS" },
  });
  await prisma.streamRevocationOutbox.create({
    data: {
      kind: "ERASURE_REVOKE",
      erasureRequestId: request.id,
      planType: "CLASS",
      planId: randomUUID(),
    },
  });

  const response = await process(request.id);

  expect(response.status).toBe(202);
  expect((await response.json()).owedSteps).toEqual([
    "Stream revocation ERASURE_REVOKE (PENDING)",
  ]);
});

it("keeps a request the sweep completed closed when an older admin attempt then fails its file step", async () => {
  mockOperator.id = (await seedUser("ADMIN")).userId;
  const { userId } = await seedUser();
  await prisma.user.update({
    where: { id: userId },
    data: { erasedAt: longErased(), pseudonymousId: `pseudo-${randomUUID()}` },
  });
  const request = await prisma.erasureRequest.create({
    data: { userId, status: "IN_PROGRESS" },
  });
  const storage = await prisma.vendorErasureOutbox.create({
    data: {
      erasureRequestId: request.id,
      vendor: "STORAGE",
      vendorRef: userId,
      status: "RETRY",
      attempts: 1,
      nextRetryAt: new Date("2000-01-01T00:00:00Z"),
      // The oldest row, so the sweep reaches it before any other suite's.
      createdAt: new Date("2000-01-01T00:00:00Z"),
    },
  });
  // The admin attempt is overtaken: the sweep confirms the files and completes
  // the request, then the admin attempt's own listing fails.
  mockProfileFiles.once = async () => {
    await retryModerationEnforcement();
    return ["profile_files:profile-images: listing failed — re-run required"];
  };

  const response = await process(request.id);

  expect(response.status).toBe(409);
  expect(await requestStatus(request.id)).toBe("COMPLETED");
  expect(
    await prisma.vendorErasureOutbox.findUniqueOrThrow({
      where: { id: storage.id },
      select: { status: true },
    }),
  ).toEqual({ status: "SENT" });
});

it("leaves a scrubbed request in progress when a read after the scrub fails, so the sweep completes it", async () => {
  mockOperator.id = (await seedUser("ADMIN")).userId;
  const { userId } = await seedUser();
  await prisma.user.update({
    where: { id: userId },
    data: { erasedAt: longErased(), pseudonymousId: `pseudo-${randomUUID()}` },
  });
  const request = await prisma.erasureRequest.create({
    data: { userId, status: "PENDING" },
  });
  // The pass's last step fails here, so the route reads what is owed.
  mockProfileFiles.failures = ["profile_files: listing failed"];
  const read = vi
    .spyOn(prisma.vendorErasureOutbox, "findMany")
    .mockRejectedValueOnce(new Error("connection lost"));

  const response = await process(request.id);

  expect(read).toHaveBeenCalled();
  read.mockRestore();
  mockProfileFiles.failures = [];
  expect(response.status).toBe(500);
  expect(await requestStatus(request.id)).toBe("IN_PROGRESS");
  await prisma.vendorErasureOutbox.updateMany({
    where: { erasureRequestId: request.id, status: "RETRY" },
    data: { nextRetryAt: new Date("2000-01-01T00:00:00Z") },
  });
  await retryModerationEnforcement();
  expect(await requestStatus(request.id)).toBe("COMPLETED");
});
