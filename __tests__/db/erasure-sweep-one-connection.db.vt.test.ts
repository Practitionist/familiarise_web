/**
 * The vendor retry sweep on a one-connection pool, as on Netlify: a storage step
 * that holds the connection past the connect timeout fails nothing beside it.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma, { type Db } from "../../lib/prisma";
import { seedUser } from "./seed";

const mockOwner = vi.hoisted(() => ({ id: "" }));
const mockRun = vi.hoisted(() => ({
  clockSkewMs: 0,
  order: [] as string[],
  storageStarted: () => {},
  storage: Promise.resolve(),
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));
vi.mock("../../lib/stream-client", async () => ({
  ...(await vi.importActual<
    typeof import("../fixtures/erasure-stream-client-stub.vt")
  >("../fixtures/erasure-stream-client-stub.vt")),
  // The drains start nine and a half seconds into the run, late enough to hand over between them.
  isStreamConfigured: () => {
    mockRun.clockSkewMs = 9_500;
    return true;
  },
}));
vi.mock("../../lib/stream/access-revocation", () => ({
  redriveAccessRevocation: async (row: { userId: string }) => {
    if (row.userId !== mockOwner.id) return null;
    mockRun.order.push("revocation");
    // Long enough for a storage step that runs beside this one to take the connection.
    await Promise.race([
      mockRun.storage,
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    return null;
  },
}));
vi.mock("../../lib/compliance/erasure/scrub-user", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/compliance/erasure/scrub-user")
  >("../../lib/compliance/erasure/scrub-user")),
  redriveErasedUserStoredFiles: async (db: Db, userId: string) => {
    if (userId !== mockOwner.id) return { kind: "sent" };
    mockRun.order.push("storage");
    await db.$transaction(
      async (tx) => {
        mockRun.storageStarted();
        await tx.$queryRaw`SELECT pg_sleep(3.5)::text`;
      },
      { maxWait: 5_000, timeout: 8_000 },
    );
    return { kind: "sent" };
  },
}));

/** The sweep in a fresh registry whose own pool holds one connection. */
async function sweepOnOneConnection() {
  const shared = globalThis as { prisma?: unknown };
  const cached = shared.prisma;
  jest.replaceProperty(process, "env", { ...process.env, PG_POOL_MAX: "1" });
  shared.prisma = undefined;
  try {
    await vi.resetModules();
    await (async () => {
      const single = (await import("../../lib/prisma")).default;
      const { retryModerationEnforcement } =
        await import("../../scripts/cleanup/retry-moderation-enforcement");
      // Loaded now, so the sweep's clock is not spent on transpiling them.
      await import("../../lib/compliance/erasure/scrub-user");
      await import("../../lib/stream/collaborator-access");
      try {
        await retryModerationEnforcement({ limit: 1 });
      } finally {
        await single.$disconnect();
      }
    })();
  } finally {
    shared.prisma = cached;
  }
}

it("settles the revocation, the storage step and a request left to complete", async () => {
  const { userId } = await seedUser();
  mockOwner.id = userId;
  mockRun.storage = new Promise((resolve) => {
    mockRun.storageStarted = resolve;
  });
  const realNow = Date.now;
  vi.spyOn(Date, "now").mockImplementation(
    () => realNow() + mockRun.clockSkewMs,
  );
  // Older than any other suite's rows, so a run of one row each takes these.
  const oldest = new Date("1999-01-01T00:00:00Z");
  const settled = await prisma.erasureRequest.create({
    data: {
      userId,
      status: "IN_PROGRESS",
      requestedAt: oldest,
      vendorErasureRetries: {
        create: {
          vendor: "STORAGE",
          vendorRef: userId,
          status: "SENT",
          completedAt: oldest,
        },
      },
    },
    select: { id: true },
  });
  const revocation = await prisma.streamRevocationOutbox.create({
    data: {
      kind: "EVENT_CHANNEL_REMOVE",
      userId,
      planId: randomUUID(),
      createdAt: oldest,
    },
    select: { id: true },
  });
  const step = await prisma.vendorErasureOutbox.create({
    data: {
      erasureRequest: {
        create: { userId: (await seedUser()).userId, status: "IN_PROGRESS" },
      },
      vendor: "STORAGE",
      vendorRef: userId,
      createdAt: oldest,
    },
    select: { id: true },
  });

  await sweepOnOneConnection().catch(() => undefined);
  vi.restoreAllMocks();

  expect(
    await prisma.erasureRequest.findUniqueOrThrow({
      where: settled,
      select: { status: true },
    }),
  ).toEqual({ status: "COMPLETED" });
  expect(
    await prisma.streamRevocationOutbox.findUniqueOrThrow({
      where: revocation,
      select: { status: true },
    }),
  ).toEqual({ status: "SENT" });
  expect(
    await prisma.vendorErasureOutbox.findUniqueOrThrow({
      where: step,
      select: { status: true },
    }),
  ).toEqual({ status: "SENT" });
  expect(mockRun.order).toEqual(["revocation", "storage"]);
}, 40_000);
