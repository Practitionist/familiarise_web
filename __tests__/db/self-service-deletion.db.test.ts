/**
 * Deleting one's own account on real Postgres. Every vendor is down at that
 * moment, and the sweep later finishes each step: for a person with history
 * that must be kept, and for one whose account row goes too. Stream's delete
 * runs as a task, and a request completes only once that task is done.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { ModerationReportStatus } from "@prisma/client";
import { NextRequest } from "next/server";
import prisma, { type Tx } from "../../lib/prisma";
import { fakeStorage, PDF_BYTES } from "../fixtures/fake-object-storage";
import { retryModerationEnforcement } from "../../scripts/cleanup/retry-moderation-enforcement";
import { HOUR_MS, seedHost } from "./booking/harness";
import { seedWebinar } from "./booking/harness-seats";
import { holdOpen, someoneWaits } from "./erasure-harness";
import { seedConsultationRoom } from "./stream/harness-rooms";
import { publicObjectUrl } from "../../lib/storage/public-object-url";
import { seedUser } from "./seed";

const SUPABASE_URL = "https://db-tier.supabase.test";
globalThis.process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
globalThis.process.env.R2_DIGITAL_PRODUCTS_BUCKET = "db-tier-products";
globalThis.process.env.RESEND_WEBHOOK_SECRET = "whsec_db_tier";

/**
 * Every vendor at once, what each was asked to erase, how Stream's delete task stands
 * ("unreadable" when Stream cannot be asked), and whether Stream already lost the user.
 */
const mockVendors = vi.hoisted(() => ({
  down: false,
  erased: [] as string[],
  task: "completed",
  /** What the task says of each item it deleted. */
  taskResult: undefined as undefined | Record<string, unknown>,
  userGone: false,
  /** Stream loses the user as soon as it accepts a delete. */
  goneAfterDelete: false,
  /** Runs once, inside the next revocation of a Stream user's tokens. */
  onRevoke: null as null | (() => Promise<void>),
}));
/** Stream's answer for a user it no longer has. */
const mockNotFound = vi.hoisted(
  () => () => Object.assign(new Error("user does not exist"), { code: 16 }),
);
const mockAsk = vi.hoisted(() => (what: string) => {
  if (mockVendors.down) throw new Error("vendor 503");
  mockVendors.erased.push(what);
});

vi.mock(
  "../../lib/supabase-storage-core",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/fake-object-storage")>(
        "../fixtures/fake-object-storage",
      )
    ).fakeStorageCore,
);
vi.mock("../../lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("../../lib/storage/r2-client")>(
    "../../lib/storage/r2-client",
  )),
  isR2Configured: () => true,
  listR2Keys: async () => ({ keys: [], truncated: false }),
  deleteR2Object: async () => ({ success: true }),
}));
vi.mock("../../lib/stream-client", async () => ({
  ...(await vi.importActual<
    typeof import("../fixtures/erasure-stream-client-stub")
  >("../fixtures/erasure-stream-client-stub")),
  withStreamCircuitBreaker: (run: () => unknown) => run(),
  isExpectedStreamError: (error: unknown) =>
    error instanceof Error && "code" in error && error.code === 16,
  getStreamChatClient: () => ({
    revokeUserToken: async () => {
      const run = mockVendors.onRevoke;
      mockVendors.onRevoke = null;
      await run?.();
      return {};
    },
    deleteUsers: async ([id]: string[]) => {
      if (mockVendors.userGone) throw mockNotFound();
      mockAsk(`stream:${id}`);
      if (mockVendors.goneAfterDelete) mockVendors.userGone = true;
      return { task_id: `task-${id}` };
    },
    getTask: async (taskId: string) => {
      if (mockVendors.task === "unreadable") throw new Error("Stream 503");
      return {
        task_id: taskId,
        status: mockVendors.task,
        result: mockVendors.taskResult,
      };
    },
    queryChannels: async () => [],
  }),
  getStreamVideoClient: () => ({
    video: {
      queryCalls: async () => ({ calls: [] }),
      call: () => ({ listRecordings: async () => ({ recordings: [] }) }),
    },
  }),
}));
vi.mock("../../lib/novu/subscriber", () => ({
  removeSubscriber: async () => undefined,
  deleteSubscriber: async (id: string) => {
    if (mockVendors.down) return false;
    mockVendors.erased.push(`novu:${id}`);
    return true;
  },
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
  deleteRazorpayCustomerTokens: async (id: string) => mockAsk(`razorpay:${id}`),
  eraseRazorpayCustomerPii: async () => undefined,
}));
// The sweep's mutual exclusion is a lease the database tier need not hold.
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));
// The delivery webhook's signature is the provider's to check.
vi.mock("resend", () => ({
  Resend: vi.fn(function () {
    return {
      webhooks: {
        verify: ({ payload }: { payload: string }) => JSON.parse(payload),
      },
    };
  }),
}));
// An inline send that timed out leaves the row for the relay; the relay is simulated below.
vi.mock("../../lib/email/deliver", async () => ({
  ...(await vi.importActual<typeof import("../../lib/email/deliver")>(
    "../../lib/email/deliver",
  )),
  attempt: async () => ({ success: false, error: new Error("timed out") }),
}));
vi.mock("../../lib/auth/step-up", () => ({
  requireFreshSession: () => null,
}));
const mockActor = vi.hoisted(() => ({ id: "" }));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: mockActor } }),
  requireBackofficeSurface: async () => ({
    session: {
      user: { ...mockActor, role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));

import { purgeUnverifiedUsers } from "../../lib/auth/purge-unverified-users";
import { DELETE } from "../../app/api/user/[id]/route";
import { GET as listRequests } from "../../app/api/admin/erasure-requests/route";
import { POST as reject } from "../../app/api/admin/erasure-requests/[id]/reject/route";
import { POST as process } from "../../app/api/admin/erasure-requests/[id]/process/route";
import { POST as fileRequest } from "../../app/api/users/me/erasure-requests/route";
import { eraseRequest } from "../fixtures/erasure-door";
import { POST as resendWebhook } from "../../app/api/webhooks/resend/route";
import { POST as decideReport } from "../../app/api/staff/moderation/reports/[reportId]/action/route";
import { POST as takeDown } from "../../app/api/admin/digital-products/[id]/takedown/route";
import {
  returnUnscrubbedRequest,
  selfServiceErasureState,
} from "../../lib/compliance/erasure/request-completion";

beforeEach(() => {
  fakeStorage.reset();
  mockVendors.down = false;
  mockVendors.erased = [];
  mockVendors.task = "completed";
  mockVendors.taskResult = undefined;
  mockVendors.userGone = false;
  mockVendors.goneAfterDelete = false;
  mockVendors.onRevoke = null;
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
async function fourHoursLater(userId: string, requestId?: string) {
  const ago = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const due = { nextRetryAt: ago, createdAt: new Date("2000-01-01T00:00:00Z") };
  const id = requestId ?? (await requestOf(userId)).id;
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

    // Stream accepts the delete, and its task is still running.
    mockVendors.down = false;
    mockVendors.task = "running";
    for (let pass = 0; pass < 2; pass++) {
      await fourHoursLater(userId);
      await retryModerationEnforcement();
    }

    expect(await steps(userId)).toMatchObject({
      STREAM: "PENDING",
      ACCOUNT: "PENDING",
    });
    expect(await requestOf(userId)).toMatchObject({ status: "IN_PROGRESS" });

    mockVendors.task = "completed";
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

it("deletes the files of a purged unfinished account after an outage, though its row is gone", async () => {
  const { userId } = await seedUser();
  await prisma.user.update({
    where: { id: userId },
    data: {
      emailVerified: true,
      createdAt: new Date(Date.now() - 31 * 86_400_000),
    },
  });
  const { avatar } = await seedVendorCopies(userId);

  await purgeUnverifiedUsers();

  expect(await prisma.user.count({ where: { id: userId } })).toBe(0);
  expect(await steps(userId)).toEqual({ STORAGE: "PENDING" });

  fakeStorage.hooks.beforeRemove = async () => {
    throw new Error("storage 503");
  };
  await fourHoursLater(userId);
  await retryModerationEnforcement();
  expect(await steps(userId)).toEqual({ STORAGE: "RETRY" });
  expect(fakeStorage.has("profile-images", avatar)).toBe(true);

  fakeStorage.hooks.beforeRemove = null;
  await fourHoursLater(userId);
  await retryModerationEnforcement();
  expect(fakeStorage.has("profile-images", avatar)).toBe(false);
  expect(await steps(userId)).toEqual({ STORAGE: "SENT" });
  expect(await requestOf(userId)).toMatchObject({ status: "COMPLETED" });
});

it("a second click repeats nothing: one request, the same answer", async () => {
  const { userId } = await seedUser();
  // Stream is still deleting between the clicks.
  mockVendors.task = "running";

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

it("never settles Stream's step on a repeated delete Stream answers not found while an earlier task is unconfirmed", async () => {
  const { userId } = await seedUser();
  mockVendors.task = "running";
  await deleteOwnAccount(userId);
  const stream = () =>
    prisma.vendorErasureOutbox.findFirstOrThrow({
      where: { vendorRef: userId, vendor: "STREAM" },
      select: { status: true, payload: true },
    });
  const drain = async () => {
    await fourHoursLater(userId);
    await retryModerationEnforcement();
  };
  expect(await stream()).toMatchObject({
    status: "PENDING",
    payload: { streamTaskId: `task-${userId}` },
  });

  // Stream cannot be asked about the task, and has already lost the user record.
  mockVendors.task = "unreadable";
  mockVendors.userGone = true;
  await drain();
  await drain();
  expect(await stream()).toMatchObject({
    status: "RETRY",
    payload: { streamTaskId: `task-${userId}` },
  });

  // The task failed: a repeated delete that finds no user proves nothing either.
  mockVendors.task = "failed";
  await drain();
  await drain();
  expect((await stream()).status).not.toBe("SENT");
  expect(await requestOf(userId)).toMatchObject({ status: "IN_PROGRESS" });

  // A new delete Stream accepts and completes settles it.
  mockVendors.userGone = false;
  mockVendors.task = "completed";
  await drain();
  await drain();
  expect((await stream()).status).toBe("SENT");
  expect(await requestOf(userId)).toMatchObject({ status: "COMPLETED" });
});

it("keeps Stream's step owed when its task completes with an error for the person", async () => {
  const { userId } = await seedUser();
  mockVendors.taskResult = {
    [userId]: { status: "error", error: "messages not deleted" },
  };
  await deleteOwnAccount(userId);
  await fourHoursLater(userId);
  await retryModerationEnforcement();

  expect(await streamStepOf(userId)).toMatchObject({
    status: "RETRY",
    payload: { failedStreamTaskId: `task-${userId}` },
  });
  expect(await requestOf(userId)).toMatchObject({ status: "IN_PROGRESS" });

  mockVendors.taskResult = { [userId]: { status: "ok" } };
  for (let pass = 0; pass < 2; pass++) {
    await fourHoursLater(userId);
    await retryModerationEnforcement();
  }
  expect((await streamStepOf(userId)).status).toBe("SENT");
});

/** The person's Stream erasure step as it stands. */
const streamStepOf = (userId: string) =>
  prisma.vendorErasureOutbox.findFirstOrThrow({
    where: { vendorRef: userId, vendor: "STREAM" },
    select: { status: true, payload: true },
  });

it("issues Stream's delete only from its own step, which waits on the task it recorded", async () => {
  const { userId } = await seedUser();
  mockVendors.down = true;
  await deleteOwnAccount(userId);
  mockVendors.down = false;
  mockVendors.task = "running";
  mockVendors.goneAfterDelete = true;

  // Everything else is drained while the Stream step is not yet due.
  await fourHoursLater(userId);
  await prisma.vendorErasureOutbox.updateMany({
    where: { vendorRef: userId, vendor: "STREAM" },
    data: { nextRetryAt: new Date(Date.now() + 60_000) },
  });
  await retryModerationEnforcement();
  await fourHoursLater(userId);
  await retryModerationEnforcement();

  expect(
    mockVendors.erased.filter((what) => what === `stream:${userId}`),
  ).toHaveLength(1);
  expect(await streamStepOf(userId)).toMatchObject({
    status: "PENDING",
    payload: { streamTaskId: `task-${userId}` },
  });
});

it("does not settle Stream's step on a not found after a delete whose task never reached the step", async () => {
  const { userId } = await seedUser();
  mockVendors.task = "running";
  await deleteOwnAccount(userId);
  await prisma.vendorErasureOutbox.updateMany({
    where: { vendorRef: userId, vendor: "STREAM" },
    data: { payload: { streamDeleteIssuedAt: new Date().toISOString() } },
  });
  mockVendors.userGone = true;

  await fourHoursLater(userId);
  await retryModerationEnforcement();

  expect((await streamStepOf(userId)).status).not.toBe("SENT");
  expect(await requestOf(userId)).toMatchObject({ status: "IN_PROGRESS" });
});

it("issues one delete when the sweep reaches Stream's step while the erasure's own attempt is under way", async () => {
  const { userId } = await seedUser();
  mockVendors.task = "running";
  mockVendors.goneAfterDelete = true;
  // The sweep runs after the erasure commits, inside its own attempt at Stream.
  mockVendors.onRevoke = async () => {
    await fourHoursLater(userId);
    await retryModerationEnforcement();
  };

  await deleteOwnAccount(userId);

  expect(
    mockVendors.erased.filter((what) => what === `stream:${userId}`),
  ).toHaveLength(1);
  expect(await streamStepOf(userId)).toMatchObject({
    status: "PENDING",
    payload: { streamTaskId: `task-${userId}` },
  });
});

it("settles Stream's step on a not found when the earlier attempt stopped before it asked Stream to delete", async () => {
  const { userId } = await seedUser();
  mockVendors.onRevoke = async () => {
    throw new Error("Stream 503");
  };
  await deleteOwnAccount(userId);
  mockVendors.userGone = true;

  await fourHoursLater(userId);
  await retryModerationEnforcement();

  expect((await streamStepOf(userId)).status).toBe("SENT");
});

it("takes the address off a completion notice that failed for good before the provider gave it an id", async () => {
  const email = `${randomUUID()}@db-tier.example.invalid`;
  const { id } = await prisma.emailOutbox.create({
    data: {
      recipient: email,
      subject: "Your account has been erased",
      htmlBody: "<p>Your account has been erased</p>",
      textBody: "Your account has been erased",
      emailType: "ERASURE_COMPLETED",
      entityRef: `erasure:${randomUUID()}`,
      status: "DEAD_LETTER",
      lastError: "validation_error",
    },
    select: { id: true },
  });

  await retryModerationEnforcement();

  expect(
    await prisma.emailOutbox.findUniqueOrThrow({
      where: { id },
      select: {
        recipient: true,
        subject: true,
        htmlBody: true,
        textBody: true,
      },
    }),
  ).toEqual({
    recipient: expect.stringMatching(/^erased:/),
    subject: expect.stringMatching(/^\[redacted/),
    htmlBody: expect.stringMatching(/^\[redacted/),
    textBody: null,
  });
});

/** The erasure notices staged for one request, with what each still holds. */
const noticesOf = (requestId: string) =>
  prisma.emailOutbox.findMany({
    where: { entityRef: `erasure:${requestId}` },
    select: { emailType: true, recipient: true, resendId: true },
    orderBy: { createdAt: "asc" },
  });

/** Where the address still appears among the mail rows and delivery events. */
async function addressLeft(email: string) {
  const [{ rows }] = await prisma.$queryRaw<{ rows: number }[]>`
    SELECT (SELECT count(*) FROM "EmailOutbox" WHERE "recipient" = ${email})
         + (SELECT count(*) FROM "EmailEvent"
             WHERE "recipient" = ${email} OR "payload"::text LIKE ${`%${email}%`})
      AS rows`;
  return Number(rows);
}

/** The provider's report on a message, as the delivery webhook receives it. */
function delivered(resendId: string, to: string, type = "email.delivered") {
  return resendWebhook(
    new NextRequest("http://localhost/api/webhooks/resend", {
      method: "POST",
      body: JSON.stringify({
        type,
        created_at: new Date().toISOString(),
        data: { email_id: resendId, to: [to], subject: "Erased" },
      }),
      headers: {
        "svix-id": `msg_${randomUUID()}`,
        "svix-timestamp": `${Math.floor(Date.now() / 1000)}`,
        "svix-signature": "v1,db-tier",
      },
    }),
  );
}

it("stores a report on their mail that arrives after the erasure without the address", async () => {
  const { userId } = await seedUser();
  const email = `${userId}@db-tier.example.invalid`;
  const resendId = `re_${randomUUID()}`;
  await prisma.emailOutbox.create({
    data: {
      recipient: email,
      deliveryUserId: userId,
      subject: "Your booking",
      htmlBody: "<p>Your booking</p>",
      emailType: "DB_TIER_TEST",
      status: "SENT",
      resendId,
    },
  });

  await deleteOwnAccount(userId);
  expect((await delivered(resendId, email)).status).toBe(200);

  expect(await addressLeft(email)).toBe(0);
  expect(
    await prisma.emailEvent.findFirstOrThrow({
      where: { resendId },
      select: { recipient: true, payload: true },
    }),
  ).toEqual({
    recipient: expect.stringMatching(/^erased:/),
    payload: {
      type: "email.delivered",
      created_at: expect.any(String),
      data: { email_id: resendId },
    },
  });
});

it("mails a receipt when the request is filed and one notice when it completes, to the address read before the scrub", async () => {
  const { userId } = await seedHost();
  const { email } = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true },
  });
  mockActor.id = userId;
  const file = () =>
    fileRequest(
      new Request("http://localhost/api/users/me/erasure-requests", {
        method: "POST",
        body: "{}",
      }),
    );

  expect((await file()).status).toBe(201);
  expect((await file()).status).toBe(200);
  const { id } = await requestOf(userId);
  expect(await noticesOf(id)).toEqual([
    {
      emailType: "ERASURE_REQUEST_RECEIVED",
      recipient: email,
      resendId: null,
    },
  ]);

  mockVendors.task = "running";
  const params = { params: Promise.resolve({ id }) };
  expect((await process(eraseRequest(id), params)).status).toBe(202);
  await fourHoursLater(userId, id);
  await retryModerationEnforcement();
  expect(await requestOf(userId)).toMatchObject({ status: "IN_PROGRESS" });
  expect(await noticesOf(id)).toHaveLength(1);

  mockVendors.task = "completed";
  await fourHoursLater(userId, id);
  await retryModerationEnforcement();
  await retryModerationEnforcement();

  expect(await requestOf(userId)).toMatchObject({ status: "COMPLETED" });
  const [receipt, completion] = await noticesOf(id);
  expect(receipt.recipient).toMatch(/^erased:/);
  expect(completion).toMatchObject({
    emailType: "ERASURE_COMPLETED",
    recipient: email,
  });
  expect(
    await prisma.erasureRequest.findUniqueOrThrow({
      where: { id },
      select: { noticeEmail: true },
    }),
  ).toEqual({ noticeEmail: null });

  // The provider reports before the relay stores the id; the sweep's next pass scrubs both.
  const resendId = `re_${randomUUID()}`;
  expect((await delivered(resendId, email, "email.sent")).status).toBe(200);
  await prisma.emailOutbox.updateMany({
    where: { entityRef: `erasure:${id}`, emailType: "ERASURE_COMPLETED" },
    data: { status: "SENT", resendId },
  });
  await retryModerationEnforcement();
  expect(await addressLeft(email)).toBe(0);

  // A later report is scrubbed as it is stored.
  expect((await delivered(resendId, email)).status).toBe(200);

  expect(await noticesOf(id)).toHaveLength(2);
  expect(await addressLeft(email)).toBe(0);
});

it("holds a host's deletion, at either door, while an ended free webinar waits for its attendance check", async () => {
  const webinar = await seedWebinar({
    capacity: 10,
    startsAt: new Date(Date.now() - 2 * HOUR_MS),
    price: 0,
  });
  const { userId } = webinar.host;
  const { id } = await prisma.erasureRequest.create({ data: { userId } });
  const params = { params: Promise.resolve({ id }) };
  const held = {
    code: "ERASURE_BLOCKED_ACTIVE_APPOINTMENTS",
    breakdown: expect.objectContaining({ sessionsAwaitingOutcome: 1 }),
  };

  const own = await deleteOwnAccount(userId);
  expect(own.status).toBe(409);
  expect(await own.json()).toMatchObject(held);
  const operator = await process(eraseRequest(id), params);
  expect(operator.status).toBe(409);
  expect(await operator.json()).toMatchObject(held);

  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: webinar.appointmentId },
    data: {
      completionStatus: "COMPLETED",
      outcome: "HELD",
      outcomeAt: new Date(),
    },
  });

  expect((await deleteOwnAccount(userId)).status).toBe(202);
  expect(await requestOf(userId)).toMatchObject({ id, status: "IN_PROGRESS" });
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
  expect((await process(eraseRequest(id), params)).status).toBe(409);
});

/** A file in the covers bucket, and the URL its column holds. */
function putCover(planType: string, id: string) {
  const path = `${planType}/${id}/${randomUUID()}.png`;
  fakeStorage.put("plan-images", path, PDF_BYTES);
  return { path, url: publicObjectUrl(SUPABASE_URL, "plan-images", path) };
}

/** One plan of every kind and a sold product of the expert's own, and what they share with an organisation. */
async function seedCovers() {
  const { userId, expertProfileId } = await seedHost();
  const buyer = await seedUser();
  const org = await prisma.organization.create({
    data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
  });
  const plan = (organizationId?: string) => ({
    title: `Covered ${randomUUID().slice(0, 8)}`,
    pricePaise: BigInt(50_000),
    expertProfileId,
    organizationId,
  });
  const product = (owner: object) => ({
    title: "Covered product",
    slug: `db-covered-${randomUUID()}`,
    description: "A product with a cover.",
    category: "DOCUMENT" as const,
    pricePaise: BigInt(50_000),
    status: "PUBLISHED" as const,
    ...owner,
  });
  const webinar = await prisma.webinarPlan.create({ data: plan() });
  const klass = await prisma.classPlan.create({ data: plan() });
  const oneToOne = await prisma.consultationPlan.create({ data: plan() });
  const mentorship = await prisma.mentorshipPlan.create({ data: plan() });
  const sold = await prisma.digitalProduct.create({
    data: product({ expertProfileId }),
  });
  const orgPlan = await prisma.webinarPlan.create({ data: plan(org.id) });
  const sharedPlan = await prisma.webinarPlan.create({
    data: {
      ...plan(),
      materials: {
        create: {
          fileName: "handout.pdf",
          originalName: "Handout.pdf",
          fileSize: 1024,
          mimeType: "application/pdf",
          storagePath: `plans/test/${randomUUID()}.pdf`,
          organizationId: org.id,
        },
      },
    },
  });
  const orgProduct = await prisma.digitalProduct.create({
    data: product({ organizationId: org.id }),
  });
  const purchase = await prisma.digitalProductPurchase.create({
    data: {
      productId: sold.id,
      buyerId: buyer.userId,
      amountPaise: BigInt(50_000),
      gatewayOrderId: `order_${randomUUID()}`,
      status: "SUCCEEDED",
    },
  });

  const webinarCover = putCover("webinar-plans", webinar.id);
  const classCover = putCover("class-plans", klass.id);
  const oneToOneCover = putCover("consultation-plans", oneToOne.id);
  const mentorshipCover = putCover("mentorship-plans", mentorship.id);
  const soldCover = putCover("digital-products", sold.id);
  const orgCover = putCover("webinar-plans", orgPlan.id);
  const sharedCover = putCover("webinar-plans", sharedPlan.id);
  const orgProductCover = putCover("digital-products", orgProduct.id);
  const cover = (id: string, imageUrl: string) => ({
    where: { id },
    data: { imageUrl },
  });
  await prisma.webinarPlan.update(cover(webinar.id, webinarCover.url));
  await prisma.webinarPlan.update(cover(orgPlan.id, orgCover.url));
  await prisma.webinarPlan.update(cover(sharedPlan.id, sharedCover.url));
  await prisma.classPlan.update(cover(klass.id, classCover.url));
  await prisma.consultationPlan.update(cover(oneToOne.id, oneToOneCover.url));
  await prisma.mentorshipPlan.update(cover(mentorship.id, mentorshipCover.url));
  for (const [id, { url }] of [
    [sold.id, soldCover],
    [orgProduct.id, orgProductCover],
  ] as const) {
    await prisma.digitalProduct.update({
      where: { id },
      data: { coverImagePath: url },
    });
  }
  // Uploaded but never saved, so no column names it.
  const staged = `plan-images/webinar-plans/${webinar.id}/${randomUUID()}.png`;
  fakeStorage.put("upload-staging", staged, PDF_BYTES);

  const image = { select: { imageUrl: true } } as const;
  const named = async () => [
    ...(await prisma.webinarPlan.findMany({
      where: { id: { in: [webinar.id, orgPlan.id, sharedPlan.id] } },
      ...image,
    })),
    ...(await prisma.classPlan.findMany({ where: { id: klass.id }, ...image })),
    ...(await prisma.consultationPlan.findMany({
      where: { id: oneToOne.id },
      ...image,
    })),
    ...(await prisma.mentorshipPlan.findMany({
      where: { id: mentorship.id },
      ...image,
    })),
    ...(
      await prisma.digitalProduct.findMany({
        where: { id: { in: [sold.id, orgProduct.id] } },
        select: { coverImagePath: true },
      })
    ).map((row) => ({ imageUrl: row.coverImagePath })),
  ];
  return {
    userId,
    purchaseId: purchase.id,
    staged,
    own: [
      webinarCover,
      classCover,
      oneToOneCover,
      mentorshipCover,
      soldCover,
    ].map((c) => c.path),
    organisations: [orgCover, sharedCover, orgProductCover],
    /** The cover URLs the plans and products still name. */
    namedCovers: async () =>
      (await named()).flatMap((row) => (row.imageUrl ? [row.imageUrl] : [])),
  };
}

async function eraseAsAdmin(userId: string) {
  mockActor.id = (await seedUser("ADMIN")).userId;
  const { id } = await prisma.erasureRequest.create({ data: { userId } });
  return process(eraseRequest(id), { params: Promise.resolve({ id }) });
}

it.each([
  ["their own deletion", deleteOwnAccount],
  ["an admin-processed erasure", eraseAsAdmin],
])(
  "%s deletes their covers, retried by the sweep, and keeps an organisation's",
  async (_door, erase) => {
    const seeded = await seedCovers();
    const held = (paths: string[]) =>
      paths.filter((path) => fakeStorage.has("plan-images", path));
    const kept = seeded.organisations;
    fakeStorage.hooks.beforeRemove = async () => {
      throw new Error("storage 503");
    };

    expect((await erase(seeded.userId)).status).toBe(202);

    // No page names a cover any more, though storage refused to delete the files.
    expect((await seeded.namedCovers()).sort()).toEqual(
      kept.map((c) => c.url).sort(),
    );
    expect(held(seeded.own)).toEqual(seeded.own);
    expect(await steps(seeded.userId)).toMatchObject({ STORAGE: "RETRY" });

    fakeStorage.hooks.beforeRemove = null;
    await fourHoursLater(seeded.userId);
    await retryModerationEnforcement();

    expect(held(seeded.own)).toEqual([]);
    expect(fakeStorage.has("upload-staging", seeded.staged)).toBe(false);
    expect(held(kept.map((c) => c.path))).toEqual(kept.map((c) => c.path));
    expect(await steps(seeded.userId)).toMatchObject({ STORAGE: "SENT" });
    expect(await requestOf(seeded.userId)).toMatchObject({
      status: "COMPLETED",
    });
    expect(
      await prisma.digitalProductPurchase.findUniqueOrThrow({
        where: { id: seeded.purchaseId },
        select: { status: true },
      }),
    ).toEqual({ status: "SUCCEEDED" });
  },
);

/** A moderation report against the person, filed by someone else. */
const reportAgainst =
  (status: ModerationReportStatus) => async (userId: string) => {
    const reporter = await seedUser();
    const { id } = await prisma.moderationReport.create({
      data: {
        type: "PROFILE",
        reason: "Impersonation",
        status,
        reportedById: reporter.userId,
        targetUserId: userId,
      },
    });
    return () => prisma.moderationReport.count({ where: { id } });
  };

/** A moderation report the person filed about somebody else. */
const reportBy = (status: ModerationReportStatus) => async (userId: string) => {
  const target = await seedUser();
  const { id } = await prisma.moderationReport.create({
    data: {
      type: "PROFILE",
      reason: "Impersonation",
      status,
      reportedById: userId,
      targetUserId: target.userId,
    },
  });
  return () => prisma.moderationReport.count({ where: { id } });
};

/** A report the person filed about somebody else's product. */
const productReportBy = (resolvedAt: Date | null) => async (userId: string) => {
  const seller = await seedUser();
  await productReport(new Date())(seller.userId);
  const { id } = await prisma.digitalProductReport.create({
    data: {
      reason: "Copied from my book",
      resolvedAt,
      reporter: { connect: { id: userId } },
      product: {
        connect: {
          id: (
            await prisma.digitalProduct.findFirstOrThrow({
              where: { expertProfile: { userId: seller.userId } },
            })
          ).id,
        },
      },
    },
  });
  return () => prisma.digitalProductReport.count({ where: { id } });
};

/** Files a privacy complaint by the person. */
const complaint = async (userId: string) => {
  const { id } = await prisma.dpdpGrievance.create({
    data: { userId, subject: "My data", description: "Please explain." },
  });
  return () => prisma.dpdpGrievance.count({ where: { id } });
};

/** The person's own product on sale, and a report against it by someone else. */
const productReport =
  (resolvedAt: Date | null = null) =>
  async (userId: string) => {
    const reporter = await seedUser();
    const domain = await prisma.expertiseDomain.create({
      data: { name: `db-tier-${randomUUID()}` },
    });
    const { id } = await prisma.digitalProductReport.create({
      data: {
        reporter: { connect: { id: reporter.userId } },
        reason: "Copied from my book",
        resolvedAt,
        product: {
          create: {
            title: "A product",
            slug: `db-reported-${randomUUID()}`,
            description: "A product somebody reported.",
            category: "DOCUMENT",
            pricePaise: BigInt(0),
            expertProfile: {
              create: {
                userId,
                domainId: domain.id,
                scheduleType: "WEEKLY",
              },
            },
          },
        },
      },
    });
    return () => prisma.digitalProductReport.count({ where: { id } });
  };

/** Their request to be verified as an expert, in this state. */
const verification =
  (status: "PENDING" | "REJECTED") => async (userId: string) => {
    const domain = await prisma.expertiseDomain.create({
      data: { name: `db-tier-${randomUUID()}` },
    });
    const { id } = await prisma.expertProfileVerification.create({
      data: {
        status,
        expertProfile: {
          create: { userId, domainId: domain.id, scheduleType: "WEEKLY" },
        },
      },
    });
    return () => prisma.expertProfileVerification.count({ where: { id } });
  };

it.each([
  ["keeps the person's privacy complaint", complaint, 1],
  ["keeps a report against their product", productReport(), 1],
  ["lets a settled product report go", productReport(new Date()), 0],
  ["keeps our decision to refuse them", verification("REJECTED"), 1],
  ["lets an undecided request go", verification("PENDING"), 0],
  ["keeps a report nobody has opened", reportAgainst("PENDING"), 1],
  ["keeps a report under review", reportAgainst("UNDER_REVIEW"), 1],
  ["keeps an escalated report", reportAgainst("ESCALATED"), 1],
  ["lets a decided report go", reportAgainst("DISMISSED"), 0],
  ["keeps a report they filed that nobody opened", reportBy("PENDING"), 1],
  ["keeps a report they filed, escalated", reportBy("ESCALATED"), 1],
  ["lets a decided report they filed go", reportBy("DISMISSED"), 0],
  ["keeps an open product report they filed", productReportBy(null), 1],
  [
    "lets a settled product report they filed go",
    productReportBy(new Date()),
    0,
  ],
])("the removal of the account row %s", async (_case, file, left) => {
  const { userId } = await seedUser();
  const remaining = await file(userId);

  await deleteOwnAccount(userId);
  await fourHoursLater(userId);
  await retryModerationEnforcement();

  expect(await steps(userId)).toMatchObject({ ACCOUNT: "SENT" });
  expect(await remaining()).toBe(left);
  expect(await prisma.user.count({ where: { id: userId } })).toBe(left);
  expect(await requestOf(userId)).toMatchObject({ status: "COMPLETED" });
});

it.each([
  [
    "them",
    (tx: Tx, reporterId: string, userId: string) =>
      tx.moderationReport.create({
        data: {
          type: "PROFILE",
          reason: "Impersonation",
          reportedById: reporterId,
          targetUserId: userId,
        },
      }),
  ],
  [
    "their product",
    async (tx: Tx, reporterId: string, userId: string) => {
      const { id } = await tx.digitalProduct.findFirstOrThrow({
        where: { expertProfile: { userId } },
      });
      return tx.digitalProductReport.create({
        data: { reporterId, productId: id, reason: "Copied from my book" },
      });
    },
  ],
])(
  "keeps a report against %s that was being filed while the account row was being removed",
  async (_what, file) => {
    const { userId } = await seedUser();
    // A settled report holds nothing; it only gives them a product.
    await productReport(new Date())(userId);
    await deleteOwnAccount(userId);
    await fourHoursLater(userId);
    const reporter = await seedUser();
    const filing = await holdOpen((tx) => file(tx, reporter.userId, userId));
    const removal = retryModerationEnforcement();
    // The removal runs against a report it cannot see yet.
    await someoneWaits();
    await filing.release();
    await removal;

    expect(
      (await prisma.moderationReport.count({
        where: { targetUserId: userId },
      })) +
        (await prisma.digitalProductReport.count({
          where: { reporterId: reporter.userId },
        })),
    ).toBe(1);
    expect(await prisma.user.count({ where: { id: userId } })).toBe(1);
  },
);

it("a deletion that an admin's erasure overtook still removes the account row", async () => {
  const { userId } = await seedUser();
  expect((await eraseAsAdmin(userId)).status).toBe(202);

  const response = await deleteOwnAccount(userId);

  expect(response.status).toBe(202);
  expect((await response.json()).pending).toContain(
    "the rest of your account record, unless the law makes us keep it",
  );
  expect(await prisma.erasureRequest.count({ where: { userId } })).toBe(1);
  await fourHoursLater(userId);
  await retryModerationEnforcement();
  expect(await steps(userId)).toMatchObject({ ACCOUNT: "SENT" });
  expect(await requestOf(userId)).toMatchObject({ status: "COMPLETED" });
  expect(await prisma.user.count({ where: { id: userId } })).toBe(0);
});

function rejectRequest(id: string) {
  return reject(
    new NextRequest("http://localhost/reject", {
      method: "POST",
      body: JSON.stringify({ reason: "Open dispute" }),
    }),
    { params: Promise.resolve({ id }) },
  );
}

const statusOf = async (id: string) =>
  (
    await prisma.erasureRequest.findUniqueOrThrow({
      where: { id },
      select: { status: true },
    })
  ).status;

it("a rejection that commits first leaves the cleanup on a request of the deletion's own", async () => {
  const { userId } = await seedUser();
  const { id } = await prisma.erasureRequest.create({ data: { userId } });
  const rejection = await holdOpen((tx) =>
    tx.erasureRequest.update({
      where: { id },
      data: { status: "REJECTED", completedAt: new Date() },
    }),
  );

  const deletion = deleteOwnAccount(userId);
  await someoneWaits();
  await rejection.release();
  const response = await deletion;

  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({ status: "IN_PROGRESS" });
  expect(await statusOf(id)).toBe("REJECTED");
  const staged = await prisma.vendorErasureOutbox.findMany({
    where: { vendorRef: userId },
    select: {
      erasureRequestId: true,
      erasureRequest: { select: { status: true } },
    },
  });
  expect(staged.length).toBeGreaterThan(0);
  for (const step of staged) {
    expect(step.erasureRequest).toEqual({ status: "IN_PROGRESS" });
    expect(step.erasureRequestId).not.toBe(id);
  }

  await fourHoursLater(userId, staged[0].erasureRequestId);
  await retryModerationEnforcement();
  expect(await statusOf(staged[0].erasureRequestId)).toBe("COMPLETED");
  expect(await statusOf(id)).toBe("REJECTED");
});

it.each(["PENDING", "IN_PROGRESS"] as const)(
  "a rejection of a %s request that the deletion has claimed is refused",
  async (status) => {
    const { userId } = await seedUser();
    const { id } = await prisma.erasureRequest.create({
      data: { userId, status },
    });
    const passkey = await prisma.passkey.create({
      data: {
        userId,
        publicKey: "key",
        credentialID: randomUUID(),
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
      },
    });
    // The scrub stops at the passkey, after it has claimed the request.
    const held = await holdOpen(
      (tx) =>
        tx.$queryRaw`SELECT 1 FROM "Passkey" WHERE "id" = ${passkey.id}::uuid FOR UPDATE`,
    );
    const deletion = deleteOwnAccount(userId);
    await someoneWaits();
    const rejection = rejectRequest(id);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await held.release();

    expect((await deletion).status).toBe(202);
    expect((await rejection).status).toBe(409);
    expect(await statusOf(id)).toBe("IN_PROGRESS");
  },
);

it("an admin's run rolls back when its request is closed before the scrub claims it", async () => {
  const { userId } = await seedUser();
  mockActor.id = (await seedUser("ADMIN")).userId;
  const { id } = await prisma.erasureRequest.create({ data: { userId } });
  // The run stops at the person's row, its first write.
  const held = await holdOpen(
    (tx) =>
      tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`,
  );
  const run = process(eraseRequest(id), { params: Promise.resolve({ id }) });
  await someoneWaits();
  await prisma.erasureRequest.update({
    where: { id },
    data: { status: "REJECTED" },
  });
  await held.release();

  expect((await run).status).toBe(409);
  expect(await statusOf(id)).toBe("REJECTED");
  expect(
    await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { erasedAt: true },
    }),
  ).toEqual({ erasedAt: null });
});

it("a run that failed never hands back a request whose scrub is about to commit", async () => {
  const { userId } = await seedUser();
  const { id } = await prisma.erasureRequest.create({
    data: { userId, status: "IN_PROGRESS" },
  });
  const scrub = await holdOpen((tx) =>
    tx.user.update({ where: { id: userId }, data: { erasedAt: new Date() } }),
  );
  const handBack = returnUnscrubbedRequest(prisma, { id, userId });
  await someoneWaits();
  await scrub.release();

  expect(await handBack).toBe(false);
  expect(await statusOf(id)).toBe("IN_PROGRESS");
});

it("a step still owed on a closed request is not reported as completed", async () => {
  const { userId } = await seedUser();
  await prisma.erasureRequest.create({
    data: {
      userId,
      status: "REJECTED",
      vendorErasureRetries: { create: { vendor: "NOVU", vendorRef: userId } },
    },
  });

  expect(await selfServiceErasureState(prisma, userId)).toEqual({
    status: "IN_PROGRESS",
    pending: ["your notification profile"],
  });
});

it("a settled request of theirs lets the account row go, and stays itself", async () => {
  const { userId } = await seedUser();
  await eraseAsAdmin(userId);
  await fourHoursLater(userId);
  await retryModerationEnforcement();
  const first = await requestOf(userId);
  expect(first.status).toBe("COMPLETED");

  expect((await deleteOwnAccount(userId)).status).toBe(202);
  const second = await prisma.erasureRequest.findFirstOrThrow({
    where: { userId, status: "IN_PROGRESS" },
  });
  await fourHoursLater(userId, second.id);
  await retryModerationEnforcement();

  expect(await prisma.user.count({ where: { id: userId } })).toBe(0);
  expect(
    await prisma.erasureRequest.findMany({
      where: { id: { in: [first.id, second.id] } },
      select: { userId: true, status: true },
    }),
  ).toEqual([
    { userId: null, status: "COMPLETED" },
    { userId: null, status: "COMPLETED" },
  ]);
});

it("the account row waits for the steps another request of theirs still owes", async () => {
  const { userId } = await seedUser();
  await prisma.erasureRequest.create({
    data: {
      userId,
      status: "REJECTED",
      vendorErasureRetries: {
        create: { vendor: "NOVU", vendorRef: userId, status: "DEAD_LETTER" },
      },
    },
  });
  await deleteOwnAccount(userId);
  const own = await prisma.erasureRequest.findFirstOrThrow({
    where: { userId, status: "IN_PROGRESS" },
  });
  await fourHoursLater(userId, own.id);
  await retryModerationEnforcement();

  expect(await prisma.user.count({ where: { id: userId } })).toBe(1);
  expect(
    await prisma.vendorErasureOutbox.findFirst({
      where: { erasureRequestId: own.id, vendor: "ACCOUNT" },
      select: { status: true },
    }),
  ).toEqual({ status: "PENDING" });
});

/** Staff decide, through the real door, on what a person reported before they were erased. */
async function decide(
  door: typeof decideReport,
  params: Record<string, string>,
  body: Record<string, unknown>,
) {
  mockActor.id = (await seedUser("ADMIN")).userId;
  return door(
    new NextRequest("http://localhost/decide", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Checked both sides", ...body }),
    }),
    { params: Promise.resolve(params) } as never,
  );
}

it("a report's words go when staff decide it after its reporter was erased", async () => {
  const { userId } = await seedUser();
  await reportBy("ESCALATED")(userId);
  const { id } = await prisma.moderationReport.findFirstOrThrow({
    where: { reportedById: userId },
  });
  await deleteOwnAccount(userId);
  const read = () =>
    prisma.moderationReport.findUniqueOrThrow({ where: { id } });
  expect(await read()).toMatchObject({ reason: "Impersonation" });

  const response = await decide(
    decideReport,
    { reportId: id },
    { actionType: "NO_ACTION" },
  );

  expect(response.status).toBe(200);
  expect(await read()).toMatchObject({
    status: "DISMISSED",
    reason: "[erased]",
  });
});

it("a report's words go when staff are deciding it while its reporter is erased", async () => {
  const { userId } = await seedUser();
  await reportBy("ESCALATED")(userId);
  const { id } = await prisma.moderationReport.findFirstOrThrow({
    where: { reportedById: userId },
  });
  const deciding = await holdOpen((tx) =>
    tx.moderationReport.update({
      where: { id },
      data: { status: "DISMISSED" },
    }),
  );
  const deletion = deleteOwnAccount(userId);
  await someoneWaits();
  await deciding.release();
  await deletion;

  expect(
    await prisma.moderationReport.findUniqueOrThrow({ where: { id } }),
  ).toMatchObject({ reason: "[erased]" });
});

it("a product report's words go when the product is taken down after its reporter was erased", async () => {
  const { userId } = await seedUser();
  await productReportBy(null)(userId);
  const { id, productId } = await prisma.digitalProductReport.findFirstOrThrow({
    where: { reporterId: userId },
  });
  await deleteOwnAccount(userId);
  const read = () =>
    prisma.digitalProductReport.findUniqueOrThrow({ where: { id } });
  expect(await read()).toMatchObject({ reason: "Copied from my book" });

  expect((await decide(takeDown, { id: productId }, {})).status).toBe(200);

  expect(await read()).toMatchObject({
    resolvedAt: expect.any(Date),
    reason: "[erased]",
  });
});

/** An expert whose row only an organisation's unbooked plan keeps, with everything a profile can say about them. */
async function seedDescribedExpert() {
  const { userId, expertProfileId } = await seedHost();
  const org = await prisma.organization.create({
    data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
  });
  await prisma.consultationPlan.create({
    data: {
      title: "Organisation plan",
      pricePaise: BigInt(50_000),
      expertProfileId,
      organizationId: org.id,
    },
  });
  await prisma.user.update({
    where: { id: userId },
    data: { gender: "FEMALE", twoFactorEnabled: true },
  });
  await prisma.expertProfile.update({
    where: { id: expertProfileId },
    data: {
      description: "I led payments at Acme.",
      experience: 12,
      mentoringStyle: "Direct",
      websiteUrl: "https://asha.example",
      twitterUrl: "https://x.example/asha",
      githubUrl: "https://git.example/asha",
    },
  });
  await prisma.learnerProfile.create({
    data: {
      userId,
      aboutMe: "A nurse in Pune",
      preferredLanguage: "Marathi",
      careerStage: "STUDENT",
      budgetPreference: "BUDGET",
    },
  });
  await prisma.workExperience.create({
    data: {
      userId,
      company: "Acme",
      title: "Head of Payments",
      startDate: new Date("2020-01-01"),
    },
  });
  await prisma.education.create({
    data: { userId, institution: "IIT Bombay", degree: "BTech" },
  });
  await prisma.certification.create({
    data: {
      userId,
      name: "CFA",
      issuingOrganization: "CFA Institute",
      issueDate: new Date("2021-01-01"),
      credentialId: "CFA-1234",
    },
  });
  await prisma.achievement.create({
    data: { expertProfileId, title: "Forbes 30 under 30" },
  });
  await prisma.onboardingDraft.create({
    data: { userId, payload: { name: "Asha", phone: "+919800000000" } },
  });
  await prisma.twoFactor.create({
    data: { userId, secret: "secret", backupCodes: "codes" },
  });
  await prisma.platformFeedback.create({
    data: {
      userId,
      title: "Asha here",
      description: "Call me on 98...",
      category: "GENERAL",
    },
  });
  await prisma.expertProfileVerification.create({
    data: {
      expertProfileId,
      status: "REJECTED",
      notes: "My passport name differs",
      reviewNotes: "Asha's degree",
      rejectionReason: "Asha's degree",
      feedbackDetails: "Asha's degree",
    },
  });
  await prisma.staffProfile.create({
    data: { userId, department: "Trust", position: "Head of Trust" },
  });
  await prisma.adminProfile.create({ data: { userId, notes: "Asha's note" } });
  return { userId, expertProfileId };
}

it.each([
  ["their own deletion", deleteOwnAccount],
  ["an admin-processed erasure", eraseAsAdmin],
])(
  "%s leaves nothing about the person on a row that is kept",
  async (_door, erase) => {
    const { userId, expertProfileId } = await seedDescribedExpert();

    expect((await erase(userId)).status).toBe(202);
    await fourHoursLater(userId);
    await retryModerationEnforcement();

    // The organisation's plan keeps the pseudonymous row.
    expect(await requestOf(userId)).toMatchObject({
      status: "COMPLETED",
      userId,
    });
    const where = { where: { userId } };
    expect({
      workExperience: await prisma.workExperience.count(where),
      education: await prisma.education.count(where),
      certification: await prisma.certification.count(where),
      achievement: await prisma.achievement.count({
        where: { expertProfileId },
      }),
      onboardingDraft: await prisma.onboardingDraft.count(where),
      twoFactor: await prisma.twoFactor.count(where),
    }).toEqual({
      workExperience: 0,
      education: 0,
      certification: 0,
      achievement: 0,
      onboardingDraft: 0,
      twoFactor: 0,
    });
    expect(
      await prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: {
          gender: true,
          twoFactorEnabled: true,
          expertProfile: {
            select: {
              description: true,
              experience: true,
              mentoringStyle: true,
              websiteUrl: true,
              twitterUrl: true,
              githubUrl: true,
              verificationRequests: {
                select: {
                  status: true,
                  notes: true,
                  reviewNotes: true,
                  rejectionReason: true,
                  feedbackDetails: true,
                },
              },
            },
          },
          learnerProfile: {
            select: {
              aboutMe: true,
              preferredLanguage: true,
              careerStage: true,
              budgetPreference: true,
            },
          },
          staffProfile: { select: { department: true, position: true } },
          adminProfile: { select: { notes: true } },
        },
      }),
    ).toEqual({
      gender: null,
      twoFactorEnabled: false,
      expertProfile: {
        description: null,
        experience: null,
        mentoringStyle: null,
        websiteUrl: null,
        twitterUrl: null,
        githubUrl: null,
        verificationRequests: [
          {
            status: "REJECTED",
            notes: null,
            reviewNotes: null,
            rejectionReason: null,
            feedbackDetails: null,
          },
        ],
      },
      learnerProfile: {
        aboutMe: null,
        preferredLanguage: null,
        careerStage: null,
        budgetPreference: null,
      },
      staffProfile: { department: null, position: null },
      adminProfile: { notes: null },
    });
    expect(
      await prisma.platformFeedback.findFirstOrThrow({
        ...where,
        select: { title: true, description: true, category: true },
      }),
    ).toEqual({
      title: "[erased]",
      description: "[erased]",
      category: "GENERAL",
    });
  },
);
