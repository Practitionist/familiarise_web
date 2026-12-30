/**
 * @vitest-environment node
 *
 * Accounts nobody signed in to for 12 months, on Postgres: who is mailed, who
 * is never touched, and what stops an erasure during the 14 days.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../fixtures/erasure-vendors-succeed";

const mail = vi.hoisted(() => [] as { emailType: string; text: string }[]);
vi.mock("../../lib/compliance/erasure/notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/compliance/erasure/notices")
  >("../../lib/compliance/erasure/notices")),
  sendNotice: async (
    notice: { emailType: string; message: { text?: string } } | null,
  ) => {
    if (notice) {
      mail.push({
        emailType: notice.emailType,
        text: notice.message.text ?? "",
      });
    }
  },
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));

import { purgeUnverifiedUsers } from "../../lib/auth/purge-unverified-users";
import { recordSignIn } from "../../lib/auth/session-access-log";
import { keepAccountByLink } from "../../lib/compliance/locked-out-rights";
import prisma from "../../lib/prisma";
import { seedUser } from "./seed";

const DAY = 86_400_000;
const NOW = new Date();
const later = (days: number) => new Date(NOW.getTime() + days * DAY);
const ago = (days: number) => later(-days);

let organizationId: string;
let userId: string;

/** An unfinished account that only a membership keeps, last used 13 months ago. */
async function dormant(lastSignInAt: Date | null = ago(400)) {
  const user = await prisma.user.create({
    data: {
      email: `${randomUUID()}@db-tier.example.invalid`,
      name: "Asha",
      emailVerified: true,
      onboardingCompleted: false,
      createdAt: ago(500),
      lastSignInAt,
      orgMemberships: {
        create: { organizationId, role: "MANAGER", status: "ACTIVE" },
      },
    },
  });
  return user.id;
}

const requestOf = (id: string) =>
  prisma.erasureRequest.findFirst({
    where: { userId: id },
    orderBy: { requestedAt: "desc" },
  });
const erased = async (id: string) =>
  (await prisma.user.findUniqueOrThrow({ where: { id } })).erasedAt !== null;
/** Runs the daily job until nothing is due: it erases at most one account a run. */
async function runAt(now: Date) {
  for (let i = 0; i < 20; i++) {
    const { dormantErased } = await purgeUnverifiedUsers({ now });
    if (dormantErased === 0) return;
  }
}

beforeEach(async () => {
  mail.length = 0;
  // Requests other tests left would take the one erasure of a run.
  await prisma.erasureRequest.updateMany({
    where: { status: "PENDING", processAfter: { not: null } },
    data: { status: "REJECTED" },
  });
  const organization = await prisma.organization.create({
    data: { name: "Dormant", slug: `dormant-${randomUUID()}` },
  });
  organizationId = organization.id;
  userId = await dormant();
});

it("mails after 12 months, waits 14 days, then ends the membership and erases", async () => {
  await runAt(NOW);
  const request = await requestOf(userId);
  expect(request).toMatchObject({ status: "PENDING", openedByCleanUp: true });
  expect(request!.processAfter).toEqual(later(14));
  expect(mail.some((m) => m.text.includes("/auth/keep-account#token="))).toBe(
    true,
  );

  await runAt(later(13));
  expect(await erased(userId)).toBe(false);
  expect(await prisma.erasureRequest.count({ where: { userId } })).toBe(1);

  await runAt(later(14));
  expect(await erased(userId)).toBe(true);
  expect(
    await prisma.orgMembership.count({
      where: { userId, status: { in: ["PENDING", "ACTIVE", "SUSPENDED"] } },
    }),
  ).toBe(0);
});

it("leaves an account used in the last 12 months, and one that is only 11 months old", async () => {
  const used = await dormant(ago(360));
  const young = await dormant(null);
  await prisma.user.update({
    where: { id: young },
    data: { createdAt: ago(330) },
  });
  await runAt(NOW);
  expect(await requestOf(used)).toBeNull();
  expect(await requestOf(young)).toBeNull();
});

const supportCase = (data: {
  requesterUserId: string;
  submitterUserId: string;
}) =>
  prisma.supportCase.create({
    data: {
      referenceNumber: randomUUID().slice(0, 20),
      title: "Closed long ago",
      description: "Closed long ago",
      category: "ACCOUNT",
      status: "CLOSED",
      closedAt: ago(300),
      ...data,
    },
  });
const report = (reportedById: string, targetUserId: string) =>
  prisma.moderationReport.create({
    data: {
      type: "PROFILE",
      status: "DISMISSED",
      reason: "Closed long ago",
      reportedById,
      targetUserId,
    },
  });

/** Everything that keeps an account, closed or settled where it can be. */
const KEEPS: [string, (id: string) => Promise<unknown>][] = [
  [
    "a failed payment",
    (id) =>
      prisma.payment.create({
        data: {
          userId: id,
          amountPaise: BigInt(100),
          originalAmountPaise: BigInt(100),
          paymentMethod: "UPI",
          paymentIntent: `order_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          paymentStatus: "FAILED",
          legs: { create: [{ source: "CARD", amountPaise: BigInt(100) }] },
        },
      }),
  ],
  [
    "a closed support case about them",
    async (id) =>
      supportCase({
        requesterUserId: id,
        submitterUserId: (await seedUser()).userId,
      }),
  ],
  [
    "a closed support case they filed",
    async (id) =>
      supportCase({
        requesterUserId: (await seedUser()).userId,
        submitterUserId: id,
      }),
  ],
  [
    "a dismissed report they filed",
    async (id) => report(id, (await seedUser()).userId),
  ],
  [
    "a dismissed report about them",
    async (id) => report((await seedUser()).userId, id),
  ],
  [
    "a resolved privacy complaint",
    (id) =>
      prisma.dpdpGrievance.create({
        data: {
          userId: id,
          subject: "Old",
          description: "Old",
          status: "RESOLVED",
          resolvedAt: ago(300),
        },
      }),
  ],
  [
    "an owner's membership",
    (id) =>
      prisma.orgMembership.updateMany({
        where: { userId: id },
        data: { role: "OWNER" },
      }),
  ],
  [
    "a suspension",
    (id) => prisma.user.update({ where: { id }, data: { banned: true } }),
  ],
  [
    "an invitation waiting for the address",
    async (id) => {
      const { email } = await prisma.user.findUniqueOrThrow({ where: { id } });
      // The same job deletes an unverified account after 7 days, and its invitations with it.
      const { userId: inviterId } = await seedUser();
      await prisma.user.update({
        where: { id: inviterId },
        data: { emailVerified: true, onboardingCompleted: true },
      });
      return prisma.invitation.create({
        data: {
          organizationId,
          email: email.toUpperCase(),
          role: "MANAGER",
          status: "PENDING",
          expiresAt: later(60),
          inviterId,
        },
      });
    },
  ],
];

describe("never touched", () => {
  it.each(KEEPS)("with %s", async (_what, attach) => {
    await attach(userId);
    await runAt(NOW);
    expect(await requestOf(userId)).toBeNull();
    expect(await erased(userId)).toBe(false);
  });

  it.each(KEEPS)("when %s appears in the 14 days", async (_what, attach) => {
    await runAt(NOW);
    expect(await requestOf(userId)).toMatchObject({ status: "PENDING" });
    await attach(userId);

    await runAt(later(14));
    expect(await erased(userId)).toBe(false);
    expect(await requestOf(userId)).toMatchObject({ status: "WITHDRAWN" });
  });
});

it("stops when they sign in on day 13", async () => {
  await runAt(NOW);
  vi.useFakeTimers({ toFake: ["Date"], now: later(13) });
  try {
    await recordSignIn(userId);
  } finally {
    vi.useRealTimers();
  }
  await runAt(later(14));
  expect(await erased(userId)).toBe(false);
  expect(await requestOf(userId)).toMatchObject({ status: "WITHDRAWN" });
});

it("stops by the mailed link, and asks again only after another 12 months", async () => {
  await runAt(NOW);
  const token = mail
    .map((m) => /#token=([\w-]+)/.exec(m.text)?.[1])
    .filter((t): t is string => !!t);
  for (const t of token) await keepAccountByLink(t);
  expect(await requestOf(userId)).toMatchObject({ status: "WITHDRAWN" });

  await runAt(later(200));
  expect(await prisma.erasureRequest.count({ where: { userId } })).toBe(1);
  await runAt(later(370));
  expect(await prisma.erasureRequest.count({ where: { userId } })).toBe(2);
});
