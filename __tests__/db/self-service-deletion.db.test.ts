/**
 * Deleting one's own account on real Postgres. Every vendor is down at that
 * moment, and the sweep later finishes each step: for a person with history
 * that must be kept, and for one whose account row goes too.
 */
import { randomUUID } from "node:crypto";
import type { ModerationReportStatus } from "@prisma/client";
import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { fakeStorage, PDF_BYTES } from "../fixtures/fake-object-storage";
import { retryModerationEnforcement } from "../../scripts/cleanup/retry-moderation-enforcement";
import { seedHost } from "./booking/harness";
import { seedConsultationRoom } from "./stream/harness-rooms";
import { publicObjectUrl } from "../../lib/storage/public-object-url";
import { seedUser } from "./seed";

const SUPABASE_URL = "https://db-tier.supabase.test";
globalThis.process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
globalThis.process.env.R2_DIGITAL_PRODUCTS_BUCKET = "db-tier-products";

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
  const mentorshipCover = putCover("subscription-plans", mentorship.id);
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
  return process({} as never, { params: Promise.resolve({ id }) });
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

/** Files a privacy complaint by the person. */
const complaint = async (userId: string) => {
  const { id } = await prisma.dpdpGrievance.create({
    data: { userId, subject: "My data", description: "Please explain." },
  });
  return () => prisma.dpdpGrievance.count({ where: { id } });
};

it.each([
  ["keeps the person's privacy complaint", complaint, 1],
  ["keeps a report nobody has opened", reportAgainst("PENDING"), 1],
  ["keeps a report under review", reportAgainst("UNDER_REVIEW"), 1],
  ["keeps an escalated report", reportAgainst("ESCALATED"), 1],
  ["lets a decided report go", reportAgainst("DISMISSED"), 0],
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

it("keeps a report that was being filed while the account row was being removed", async () => {
  const { userId } = await seedUser();
  await deleteOwnAccount(userId);
  await fourHoursLater(userId);
  const reporter = await seedUser();
  let file!: () => void;
  const filing = new Promise<void>((resolve) => {
    file = resolve;
  });
  let written!: () => void;
  const inserted = new Promise<void>((resolve) => {
    written = resolve;
  });
  const report = prisma.$transaction(
    async (tx) => {
      await tx.moderationReport.create({
        data: {
          type: "PROFILE",
          reason: "Impersonation",
          reportedById: reporter.userId,
          targetUserId: userId,
        },
      });
      written();
      await filing;
    },
    { timeout: 20_000 },
  );
  await inserted;
  // The removal runs against a report it cannot see yet; it commits moments later.
  setTimeout(file, 1_500);
  await retryModerationEnforcement();
  await report;

  expect(
    await prisma.moderationReport.count({ where: { targetUserId: userId } }),
  ).toBe(1);
  expect(await prisma.user.count({ where: { id: userId } })).toBe(1);
});
