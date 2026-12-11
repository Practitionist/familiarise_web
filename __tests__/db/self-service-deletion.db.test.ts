/**
 * Deleting one's own account on real Postgres. Every vendor is down at that
 * moment, and the sweep later finishes each step: for a person with history
 * that must be kept, and for one whose account row goes too.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { fakeStorage, PDF_BYTES } from "../fixtures/fake-object-storage";
import { retryModerationEnforcement } from "../../scripts/cleanup/retry-moderation-enforcement";
import { seedHost } from "./booking/harness";
import { seedConsultationRoom } from "./stream/harness-rooms";
import { seedUser } from "./seed";

/** Every vendor at once, and what each was asked to erase. */
const mockVendors = { down: false, erased: [] as string[] };
const mockAsk = (what: string) => {
  if (mockVendors.down) throw new Error("vendor 503");
  mockVendors.erased.push(what);
};

jest.mock(
  "../../lib/supabase-storage-core",
  () => jest.requireActual("../fixtures/fake-object-storage").fakeStorageCore,
);
jest.mock("../../lib/storage/r2-client", () => ({
  ...jest.requireActual("../../lib/storage/r2-client"),
  isR2Configured: () => true,
  listR2Keys: async () => ({ keys: [], truncated: false }),
  deleteR2Object: async () => ({ success: true }),
}));
jest.mock("../../lib/stream-client", () => ({
  ...jest.requireActual("../fixtures/erasure-stream-client-stub"),
  withStreamCircuitBreaker: (run: () => unknown) => run(),
  getStreamChatClient: () => ({
    revokeUserToken: async () => ({}),
    deleteUsers: async ([id]: string[]) => mockAsk(`stream:${id}`),
  }),
  getStreamVideoClient: () => ({
    video: {
      queryCalls: async () => ({ calls: [] }),
      call: () => ({ listRecordings: async () => ({ recordings: [] }) }),
    },
  }),
}));
jest.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: async (id: string) => {
    if (mockVendors.down) return false;
    mockVendors.erased.push(`novu:${id}`);
    return true;
  },
}));
jest.mock("../../lib/novu/client", () => ({
  ...jest.requireActual("../../lib/novu/client"),
  isNovuConfigured: () => true,
}));
jest.mock("../../lib/payments/core/razorpay", () => ({
  ...jest.requireActual("../../lib/payments/core/razorpay"),
  deleteRazorpayCustomerTokens: async (id: string) => mockAsk(`razorpay:${id}`),
  eraseRazorpayCustomerPii: async () => undefined,
}));
// The sweep's mutual exclusion is a lease the database tier need not hold.
jest.mock("../../lib/cron/with-cron-lock", () => ({
  ...jest.requireActual("../../lib/cron/with-cron-lock"),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));
jest.mock("../../lib/auth/step-up", () => ({
  requireFreshSession: () => null,
}));
const mockActor = { id: "" };
jest.mock("../../lib/auth-helpers", () => ({
  ...jest.requireActual("../../lib/auth-helpers"),
  requireApiAuth: async () => ({ session: { user: mockActor } }),
  requireBackofficeSurface: async () => ({ session: { user: mockActor } }),
}));

import { DELETE } from "../../app/api/user/[id]/route";
import { GET as listRequests } from "../../app/api/admin/erasure-requests/route";
import { POST as reject } from "../../app/api/admin/erasure-requests/[id]/reject/route";
import { POST as process } from "../../app/api/admin/erasure-requests/[id]/process/route";

beforeEach(() => {
  fakeStorage.reset();
  mockVendors.down = false;
  mockVendors.erased = [];
});

function deleteOwnAccount(userId: string) {
  mockActor.id = userId;
  return DELETE(new NextRequest(`http://localhost/api/user/${userId}`), {
    params: Promise.resolve({ id: userId }),
  });
}

/** Their latest request; its id outlives the account row. */
const requestOf = (userId: string) =>
  prisma.erasureRequest.findFirstOrThrow({
    where: {
      OR: [
        { userId },
        { vendorErasureRetries: { some: { vendorRef: userId } } },
      ],
    },
    select: { id: true, status: true, userId: true, completedAt: true },
  });

const steps = async (userId: string) =>
  Object.fromEntries(
    (
      await prisma.vendorErasureOutbox.findMany({
        where: { vendorRef: userId },
        select: { vendor: true, status: true },
      })
    ).map((row) => [row.vendor, row.status]),
  );

/** Four hours pass: the late-write window closes and every retry falls due, before any other suite's. */
async function fourHoursLater(userId: string) {
  const ago = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const due = { nextRetryAt: ago, createdAt: new Date("2000-01-01T00:00:00Z") };
  const { id } = await requestOf(userId);
  await prisma.user.updateMany({
    where: { id: userId },
    data: { erasedAt: ago },
  });
  await prisma.vendorErasureOutbox.updateMany({
    where: { erasureRequestId: id, status: { not: "SENT" } },
    data: due,
  });
  await prisma.streamRevocationOutbox.updateMany({
    where: { erasureRequestId: id, status: { not: "SENT" } },
    data: due,
  });
}

/** A vendor copy of each kind for the person. */
async function seedVendorCopies(userId: string) {
  const customerId = `cust_${randomUUID()}`;
  const avatar = `avatars/${userId}/${randomUUID()}.png`;
  await prisma.user.update({
    where: { id: userId },
    data: { razorpayCustomerId: customerId },
  });
  fakeStorage.put("profile-images", avatar, PDF_BYTES);
  return { customerId, avatar };
}

const OUTAGE = async () => {
  if (mockVendors.down) throw new Error("storage 503");
};

describe.each([
  [
    "with history that must be kept",
    async () => (await seedConsultationRoom(3)).learnerId,
    true,
  ],
  ["with nothing to keep", async () => (await seedUser()).userId, false],
])("an account %s", (_kind, seed, keepsRow) => {
  it("is erased though every vendor is down, and the sweep finishes every step", async () => {
    const userId = await seed();
    await prisma.consultation.updateMany({
      where: { requestedBy: { userId } },
      data: { status: "COMPLETED" },
    });
    const { customerId, avatar } = await seedVendorCopies(userId);
    mockVendors.down = true;
    fakeStorage.hooks.beforeRemove = OUTAGE;

    const response = await deleteOwnAccount(userId);
    const body = await response.json();

    expect(response.status).toBe(202);
    expect(body).toMatchObject({
      status: "IN_PROGRESS",
      message: expect.stringContaining("We are still removing"),
    });
    expect(body.pending).toHaveLength(5);
    expect(await requestOf(userId)).toMatchObject({ status: "IN_PROGRESS" });
    expect(await steps(userId)).toEqual({
      NOVU: "RETRY",
      STREAM: "RETRY",
      RAZORPAY: "RETRY",
      STORAGE: "RETRY",
      ACCOUNT: "PENDING",
    });
    expect(
      await prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { name: true },
      }),
    ).toEqual({ name: expect.stringMatching(/^Erased User /) });

    mockVendors.down = false;
    await fourHoursLater(userId);
    await retryModerationEnforcement();

    expect(await steps(userId)).toEqual({
      NOVU: "SENT",
      STREAM: "SENT",
      RAZORPAY: "SENT",
      STORAGE: "SENT",
      ACCOUNT: "SENT",
    });
    expect(mockVendors.erased).toEqual(
      expect.arrayContaining([
        `stream:${userId}`,
        `novu:${userId}`,
        `razorpay:${customerId}`,
      ]),
    );
    expect(fakeStorage.has("profile-images", avatar)).toBe(false);
    expect(await requestOf(userId)).toMatchObject({
      status: "COMPLETED",
      completedAt: expect.any(Date),
      userId: keepsRow ? userId : null,
    });
    expect(await prisma.user.count({ where: { id: userId } })).toBe(
      keepsRow ? 1 : 0,
    );
  });
});

it("keeps the account row while a file is still owed, and removes it once that is confirmed", async () => {
  const { userId } = await seedUser();
  await seedVendorCopies(userId);
  mockVendors.down = true;
  fakeStorage.hooks.beforeRemove = OUTAGE;
  await deleteOwnAccount(userId);

  // Only storage stays down.
  mockVendors.down = false;
  fakeStorage.hooks.beforeRemove = async () => {
    throw new Error("storage 503");
  };
  await fourHoursLater(userId);
  await retryModerationEnforcement();

  expect(await steps(userId)).toMatchObject({
    STORAGE: "RETRY",
    ACCOUNT: "PENDING",
  });
  expect(await prisma.user.count({ where: { id: userId } })).toBe(1);

  fakeStorage.hooks.beforeRemove = null;
  await fourHoursLater(userId);
  await retryModerationEnforcement();

  expect(await requestOf(userId)).toMatchObject({ status: "COMPLETED" });
  expect(await prisma.user.count({ where: { id: userId } })).toBe(0);
});

it("a second click repeats nothing: one request, the same answer", async () => {
  const { userId } = await seedUser();

  const [first, second] = [
    await deleteOwnAccount(userId),
    await deleteOwnAccount(userId),
  ];

  expect([first.status, second.status]).toEqual([202, 202]);
  expect(await second.json()).toEqual(await first.json());
  expect(await prisma.erasureRequest.count({ where: { userId } })).toBe(1);
});

it("two clicks at once share one request", async () => {
  const { userId } = await seedUser();

  const responses = await Promise.all([
    deleteOwnAccount(userId),
    deleteOwnAccount(userId),
  ]);

  expect(responses.map((r) => r.status)).toEqual([202, 202]);
  expect(await prisma.erasureRequest.count({ where: { userId } })).toBe(1);
});

it("takes over the person's own open request", async () => {
  const { userId } = await seedUser();
  const { id } = await prisma.erasureRequest.create({ data: { userId } });

  await deleteOwnAccount(userId);

  expect(await requestOf(userId)).toMatchObject({ id, status: "IN_PROGRESS" });
});

it("erases in place an expert whose payout account must be kept", async () => {
  const { userId, expertProfileId } = await seedHost();
  await prisma.payoutAccount.create({
    data: { expertProfileId, provider: "RAZORPAY" },
  });

  expect((await deleteOwnAccount(userId)).status).toBe(202);
  await fourHoursLater(userId);
  await retryModerationEnforcement();

  expect(await requestOf(userId)).toMatchObject({
    status: "COMPLETED",
    userId,
  });
});

it("leaves no request behind when a live booking refuses the deletion", async () => {
  const { learnerId } = await seedConsultationRoom(3);

  const response = await deleteOwnAccount(learnerId);

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: "ERASURE_BLOCKED_ACTIVE_BOOKINGS",
  });
  expect(
    await prisma.erasureRequest.count({ where: { userId: learnerId } }),
  ).toBe(0);
});

it("shows an admin the deletion as self-service, refuses a rejection, and keeps it once the account is gone", async () => {
  const { userId } = await seedUser();
  await deleteOwnAccount(userId);
  const { id } = await requestOf(userId);
  const listed = async (open: 0 | 1) => {
    const res = await listRequests(
      new NextRequest(
        `http://localhost/api/admin/erasure-requests?open=${open}&limit=100`,
      ),
    );
    const { data } = await res.json();
    return data.find((row: { id: string }) => row.id === id);
  };
  const params = { params: Promise.resolve({ id }) };

  expect(await listed(1)).toMatchObject({
    selfService: true,
    owedSteps: expect.arrayContaining([expect.stringMatching(/^ACCOUNT /)]),
  });
  const rejection = await reject(
    new NextRequest("http://localhost/reject", {
      method: "POST",
      body: JSON.stringify({ reason: "Open dispute" }),
    }),
    params,
  );
  expect(rejection.status).toBe(409);
  expect(await rejection.json()).toMatchObject({
    code: "ERASURE_ALREADY_DONE",
  });

  await prisma.user.delete({ where: { id: userId } });
  expect(await listed(1)).toMatchObject({ selfService: true, user: null });
  expect((await process({} as never, params)).status).toBe(409);
});
