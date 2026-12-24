/**
 * Notices staged in the transaction of the change they report, on real Postgres: when the
 * outbox write fails neither the change nor a notice is left, the retry writes both once,
 * and a template that throws never stops the change.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { APIError } from "better-auth/api";
import prisma from "../../lib/prisma";
import { fakeStorage, PDF_BYTES } from "../fixtures/fake-object-storage";
import { opsAdmin, renderFault, stageFault } from "./booking/harness-edges.vt";
import { seedHost } from "./booking/harness";
import { seedUser } from "./seed";
import { seedConsultationRoom } from "./stream/harness-rooms.vt";

vi.mock("server-only", () => ({}));
vi.mock("../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./booking/harness-edges.vt")>(
      "./booking/harness-edges.vt",
    )
  ).markupEmailMock(),
);
vi.mock("../../lib/email/deliver", async () =>
  (
    await vi.importActual<typeof import("./booking/harness-edges.vt")>(
      "./booking/harness-edges.vt",
    )
  ).stageFaultMock(),
);
const mockBellFault = vi.hoisted(() => ({ on: false }));
vi.mock("../../lib/novu/outbox", async () => {
  const actual = await vi.importActual<typeof import("../../lib/novu/outbox")>(
    "../../lib/novu/outbox",
  );
  return {
    ...actual,
    stageTrigger: async (...args: Parameters<typeof actual.stageTrigger>) => {
      if (mockBellFault.on) throw new Error("bell write failed");
      return actual.stageTrigger(...args);
    },
  };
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
vi.mock("../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./booking/harness-edges.vt")>(
      "./booking/harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../lib/stream/recording-retention", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/stream/recording-retention")
  >("../../lib/stream/recording-retention")),
  purgeExpiredRecordingAssets: async () => ({ success: true }),
}));
const mockCaller = vi.hoisted(() => ({ id: "", role: "USER", name: "Caller" }));
const mockSession = vi.hoisted(() => () => ({
  user: { ...mockCaller },
  session: { id: globalThis.crypto.randomUUID(), createdAt: new Date() },
}));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => mockSession(),
}));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await (
    await vi.importActual<typeof import("./booking/harness-edges.vt")>(
      "./booking/harness-edges.vt",
    )
  ).opsAdminAuthMock()),
  requireApiAuth: async () => ({ session: mockSession() }),
}));
vi.mock("../../lib/auth/operators", () => ({
  sendOperatorSetupLink: async () => undefined,
}));
vi.mock("../../lib/auth", () => ({
  auth: {
    api: {
      verifyPassword: async () => ({ status: true }),
      verifyTOTP: async () => {
        throw new APIError("UNAUTHORIZED");
      },
    },
  },
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

import { DELETE as resetTwoFactor } from "../../app/api/admin/team/members/[userId]/two-factor/route";
import { POST as commitDocument } from "../../app/api/appointments/[appointmentId]/documents/route";
import { POST as reviewDocument } from "../../app/api/appointments/[appointmentId]/documents/[documentId]/review/route";
import { POST as requestUploadUrl } from "../../app/api/appointments/[appointmentId]/documents/upload-url/route";
import {
  DELETE as deletePayoutAccount,
  PATCH as patchPayoutAccount,
} from "../../app/api/consultant/payout-accounts/[id]/route";
import { DELETE as deleteRecording } from "../../app/api/stream/recordings/[recordingId]/route";
import { POST as sendFeedback } from "../../app/api/user/feedbacks/route";
import { POST as reauthenticate } from "../../app/api/user/reauthenticate/route";
import { TWO_FACTOR_MAX_FAILED_ATTEMPTS } from "../../lib/auth/two-factor-lockout";
import { confirmSubscription } from "../../lib/newsletter/service";
import { generateConfirmToken } from "../../lib/newsletter/tokens";

beforeEach(() => {
  fakeStorage.reset();
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStorage.fetch);
});
afterEach(() => {
  stageFault.emailType = null;
  renderFault.on = false;
  mockBellFault.on = false;
  vi.restoreAllMocks();
});

const request = (method: string, body: object = {}) =>
  new NextRequest("http://localhost/api", {
    method,
    body: JSON.stringify(body),
  });
const at = <T extends object>(params: T) => ({
  params: Promise.resolve(params),
});
const addressOf = (userId: string) => `${userId}@db-tier.example.invalid`;

/** One change with a notice: its door, whether it stands, and whom it tells. */
interface Change {
  /** Runs the door once and answers its status. */
  run: () => Promise<number>;
  stands: () => Promise<boolean>;
  /** The recipient's address, and their user id when the notice also rings a bell. */
  tells: { address: string; bell?: string };
}

interface ChangeCase {
  name: string;
  emailType: string;
  seed: () => Promise<Change>;
  /** What the same request answers once the change stands; absent when a repeat is a new change. */
  repeat?: number;
}

const FILE = {
  originalName: "notes.pdf",
  mimeType: "application/pdf",
  fileSize: PDF_BYTES.length,
};

async function documentUpload(): Promise<Change> {
  const room = await seedConsultationRoom();
  const booking = at({ appointmentId: room.appointmentId });
  Object.assign(mockCaller, { id: room.learnerId, role: "USER" });
  const { storagePath } = await (
    await requestUploadUrl(request("POST", FILE), booking)
  ).json();
  fakeStorage.put("upload-staging", `documents/${storagePath}`, PDF_BYTES);
  return {
    run: async () =>
      (
        await commitDocument(
          request("POST", { ...FILE, storagePath }),
          at({ appointmentId: room.appointmentId }),
        )
      ).status,
    stands: async () =>
      (await prisma.appointmentDocument.count({
        where: { appointmentId: room.appointmentId },
      })) === 1,
    tells: { address: addressOf(room.hostId), bell: room.hostId },
  };
}

async function documentReview(): Promise<Change> {
  const room = await seedConsultationRoom();
  const { id: documentId } = await prisma.appointmentDocument.create({
    data: {
      appointmentId: room.appointmentId,
      fileName: "cv.pdf",
      originalName: "cv.pdf",
      fileSize: 10,
      mimeType: "application/pdf",
      storagePath: `${room.appointmentId}/${randomUUID()}.pdf`,
      uploadedByRole: "LEARNER",
      reviewStatus: "PENDING",
    },
    select: { id: true },
  });
  Object.assign(mockCaller, { id: room.hostId, role: "USER" });
  return {
    run: async () =>
      (
        await reviewDocument(
          request("POST", { reviewStatus: "APPROVED" }),
          at({ appointmentId: room.appointmentId, documentId }),
        )
      ).status,
    stands: async () =>
      (await prisma.appointmentDocument.count({
        where: { id: documentId, reviewStatus: "APPROVED" },
      })) === 1,
    tells: { address: addressOf(room.learnerId), bell: room.learnerId },
  };
}

async function recordingRemoval(): Promise<Change> {
  const room = await seedConsultationRoom();
  const { id: recordingId } = await prisma.recording.create({
    data: {
      title: "Consultation: Mock interview",
      durationInMinutes: 60,
      recordedAt: room.endsAt,
      meetingId: room.meetingId,
    },
    select: { id: true },
  });
  Object.assign(mockCaller, { id: room.hostId, role: "USER" });
  return {
    run: async () =>
      (await deleteRecording(request("DELETE"), at({ recordingId }))).status,
    stands: async () =>
      (await prisma.recording.count({
        where: { id: recordingId, status: "EXPIRED" },
      })) === 1,
    tells: { address: addressOf(room.learnerId), bell: room.learnerId },
  };
}

/** An expert paid before, whose second account can take the default over. */
async function twoPayoutAccounts() {
  const host = await seedHost();
  Object.assign(mockCaller, { id: host.userId, role: "USER" });
  const account = async (isDefault: boolean) =>
    (
      await prisma.payoutAccount.create({
        data: {
          expertProfileId: host.expertProfileId,
          provider: "RAZORPAY",
          isDefault,
        },
        select: { id: true },
      })
    ).id;
  const [current, other] = [await account(true), await account(false)];
  return {
    current,
    other,
    stands: async () =>
      (await prisma.payoutAccount.count({
        where: { id: other, isDefault: true },
      })) === 1,
    tells: { address: addressOf(host.userId) },
  };
}

async function payoutDefaultSwitch(): Promise<Change> {
  const { other, ...change } = await twoPayoutAccounts();
  return {
    ...change,
    run: async () =>
      (
        await patchPayoutAccount(
          request("PATCH", { isDefault: true }),
          at({ id: other }),
        )
      ).status,
  };
}

async function payoutDefaultDelete(): Promise<Change> {
  const { current, ...change } = await twoPayoutAccounts();
  return {
    ...change,
    run: async () =>
      (await deletePayoutAccount(request("DELETE"), at({ id: current })))
        .status,
  };
}

async function newsletterConfirmation(): Promise<Change> {
  const email = `${randomUUID()}@db-tier.example.invalid`;
  await prisma.newsletterMailingListMember.create({
    data: { email, source: "FOOTER" },
  });
  const issuedAt = Date.now();
  const answers = { CONFIRMED: 200, ALREADY_CONFIRMED: 409, INVALID: 400 };
  return {
    run: async () => {
      const token = generateConfirmToken(email, issuedAt);
      return confirmSubscription({ email, token, issuedAt }).then(
        ({ outcome }) => answers[outcome],
        () => 500,
      );
    },
    stands: async () =>
      (await prisma.newsletterMailingListMember.count({
        where: { email, status: "SUBSCRIBED" },
      })) === 1,
    tells: { address: email },
  };
}

async function operatorWithTwoFactor(failedVerificationCount = 0) {
  const { userId } = await seedUser("STAFF");
  await prisma.twoFactor.create({
    data: { userId, secret: "s", backupCodes: "c", failedVerificationCount },
  });
  return userId;
}

async function twoFactorReset(): Promise<Change> {
  Object.assign(opsAdmin, { id: (await seedUser("ADMIN")).userId });
  const userId = await operatorWithTwoFactor();
  return {
    run: async () =>
      (
        await resetTwoFactor(
          request("DELETE", { reason: "Lost phone, verified on a call" }),
          at({ userId }),
        )
      ).status,
    stands: async () =>
      (await prisma.twoFactor.count({ where: { userId } })) === 0,
    tells: { address: addressOf(userId), bell: userId },
  };
}

const CHANGES: ChangeCase[] = [
  {
    name: "a document upload",
    emailType: "DOCUMENT_UPLOADED",
    seed: documentUpload,
    repeat: 200,
  },
  {
    name: "a document review",
    emailType: "DOCUMENT_REVIEWED",
    seed: documentReview,
    repeat: 200,
  },
  {
    name: "a recording's removal",
    emailType: "RECORDING_REMOVED",
    seed: recordingRemoval,
    repeat: 410,
  },
  {
    name: "a switch of the default payout account",
    emailType: "SECURITY_EVENT",
    seed: payoutDefaultSwitch,
    repeat: 200,
  },
  {
    name: "the default payout account's deletion",
    emailType: "SECURITY_EVENT",
    seed: payoutDefaultDelete,
    repeat: 404,
  },
  {
    name: "a newsletter confirmation",
    emailType: "NEWSLETTER_WELCOME",
    seed: newsletterConfirmation,
    repeat: 409,
  },
  {
    name: "an administrator's two-factor reset",
    emailType: "SECURITY_EVENT",
    seed: twoFactorReset,
  },
];

const bellsTo = (userId: string) =>
  prisma.notificationOutbox.count({ where: { recipients: { has: userId } } });

/** The change's notices: the emails and the bells staged for the person it tells. */
const noticesOf = async (emailType: string, { tells }: Change) => ({
  emails: await prisma.emailOutbox.count({
    where: { emailType, recipient: tells.address },
  }),
  bells: tells.bell ? await bellsTo(tells.bell) : 0,
});

describe.each(CHANGES)("$name", ({ emailType, seed, repeat }) => {
  it("commits with its notice: neither on a failed write, both once on the retry", async () => {
    const change = await seed();
    stageFault.emailType = emailType;
    expect(await change.run()).toBe(500);
    stageFault.emailType = null;
    expect(await change.stands()).toBe(false);
    expect(await noticesOf(emailType, change)).toEqual({ emails: 0, bells: 0 });

    expect(await change.run()).toBeLessThan(300);
    expect(await change.stands()).toBe(true);
    const once = { emails: 1, bells: change.tells.bell ? 1 : 0 };
    expect(await noticesOf(emailType, change)).toEqual(once);

    if (repeat === undefined) return;
    expect(await change.run()).toBe(repeat);
    expect(await noticesOf(emailType, change)).toEqual(once);
  });

  it("stands when its email cannot be rendered", async () => {
    const change = await seed();
    renderFault.on = true;
    expect(await change.run()).toBeLessThan(300);
    expect(await change.stands()).toBe(true);
  });
});

it("feedback commits with the operators' bells, each role opening its own queue", async () => {
  const [author, admin, staff] = [
    (await seedUser()).userId,
    (await seedUser("ADMIN")).userId,
    (await seedUser("STAFF")).userId,
  ];
  await prisma.user.updateMany({
    where: { id: { in: [admin, staff] } },
    data: { emailVerified: true },
  });
  Object.assign(mockCaller, { id: author, role: "USER" });
  const send = async () =>
    (
      await sendFeedback(
        request("POST", {
          title: "Calendar",
          description: "Sync is slow",
          category: "BUG_REPORT",
        }),
      )
    ).status;
  const stored = () =>
    prisma.platformFeedback.count({ where: { userId: author } });

  mockBellFault.on = true;
  expect(await send()).toBe(500);
  mockBellFault.on = false;
  expect(await stored()).toBe(0);

  expect(await send()).toBe(201);
  expect(await stored()).toBe(1);
  const queueOf = async (userId: string) => {
    const rows = await prisma.notificationOutbox.findMany({
      where: { recipients: { has: userId } },
      select: { payload: true },
    });
    return rows.map(
      ({ payload }) => (payload as { dashboardUrl: string }).dashboardUrl,
    );
  };
  expect(await queueOf(admin)).toEqual(["/dashboard/admin/feedback"]);
  expect(await queueOf(staff)).toEqual(["/dashboard/staff/feedback"]);
});

describe("the wrong step-up code that locks an operator", () => {
  const wrongCode = async (userId: string) => {
    Object.assign(mockCaller, { id: userId, role: "STAFF" });
    await prisma.account.create({
      data: { userId, providerId: "credential", accountId: userId },
    });
    const res = await reauthenticate(
      request("POST", { password: "pw", totpCode: "123456" }),
    );
    expect(res.status).toBe(400);
  };
  const isLocked = async (userId: string) =>
    (await prisma.twoFactor.count({
      where: { userId, lockedUntil: { gt: new Date() } },
    })) === 1;
  const emailsTo = (userId: string) =>
    prisma.emailOutbox.count({ where: { recipient: addressOf(userId) } });

  it("stages its notice with the lock", async () => {
    const userId = await operatorWithTwoFactor(
      TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1,
    );
    await wrongCode(userId);
    expect(await isLocked(userId)).toBe(true);
    expect([await emailsTo(userId), await bellsTo(userId)]).toEqual([1, 1]);
  });

  it("still locks when the notice cannot be written", async () => {
    const userId = await operatorWithTwoFactor(
      TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1,
    );
    stageFault.emailType = "SECURITY_EVENT";
    await wrongCode(userId);
    expect(await isLocked(userId)).toBe(true);
    expect([await emailsTo(userId), await bellsTo(userId)]).toEqual([0, 0]);
  });
});
