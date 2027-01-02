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
/** When the provider takes a mail; null while none is sent. */
const provider = vi.hoisted(() => ({ takesAt: null as Date | null }));
vi.mock("../../lib/compliance/erasure/notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/compliance/erasure/notices")
  >("../../lib/compliance/erasure/notices")),
  sendNotice: async (
    notice: {
      staged: { id: string } | null;
      emailType: string;
      message: { text?: string };
    } | null,
  ) => {
    if (!notice) return;
    mail.push({
      emailType: notice.emailType,
      text: notice.message.text ?? "",
    });
    if (!provider.takesAt || !notice.staged) return;
    const { default: db } =
      await vi.importActual<typeof import("../../lib/prisma")>(
        "../../lib/prisma",
      );
    await db.emailOutbox.updateMany({
      where: { id: notice.staged.id, status: "PENDING" },
      data: {
        status: "SENT",
        sentAt: provider.takesAt,
        resendId: `re_${notice.staged.id}`,
      },
    });
  },
}));
/** Runs between the job's read of the warnings and what it does with them. */
const meanwhile = vi.hoisted(() => ({
  run: null as (() => Promise<unknown>) | null,
}));
vi.mock("../../lib/compliance/erasure/opening-warning", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/compliance/erasure/opening-warning")
  >("../../lib/compliance/erasure/opening-warning");
  return {
    ...actual,
    readOpeningWarnings: async (
      ...args: Parameters<typeof actual.readOpeningWarnings>
    ) => {
      const warnings = await actual.readOpeningWarnings(...args);
      await meanwhile.run?.();
      return warnings;
    },
  };
});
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
async function runAt(now: Date, sends = true) {
  provider.takesAt = sends ? now : null;
  for (let i = 0; i < 20; i++) {
    const { dormantErased } = await purgeUnverifiedUsers({ now });
    if (dormantErased === 0) return;
  }
}

beforeEach(async () => {
  mail.length = 0;
  meanwhile.run = null;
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
  // At once, because an open request blocks their bookings.
  expect(await requestOf(userId)).toMatchObject({ status: "WITHDRAWN" });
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

describe("a warning that did not arrive", () => {
  const openingMail = async () => {
    const request = await requestOf(userId);
    return prisma.emailOutbox.findFirstOrThrow({
      where: { entityRef: `erasure:${request!.id}` },
    });
  };
  const spared = async () => {
    expect(await erased(userId)).toBe(false);
    expect(await requestOf(userId)).toMatchObject({
      status: "WITHDRAWN",
      notes: expect.stringContaining("the warning reached nobody"),
    });
  };
  const requestsAt = async (day: number) => {
    await runAt(later(day));
    return prisma.erasureRequest.count({ where: { userId } });
  };

  it("starts the 14 days only once it was sent, and moves the link with them", async () => {
    await runAt(NOW, false);
    await runAt(later(4), false);

    const { id } = await openingMail();
    await prisma.emailOutbox.update({
      where: { id },
      data: { status: "SENT", sentAt: later(6), resendId: `re_${id}` },
    });
    await runAt(later(7));
    const request = await requestOf(userId);
    expect(request).toMatchObject({
      status: "PENDING",
      processAfter: later(20),
    });
    const [link] = await prisma.verification.findMany({
      where: { value: `${userId}:${request!.id}` },
    });
    expect(link.expiresAt).toEqual(later(20));

    await runAt(later(19));
    expect(await erased(userId)).toBe(false);
    await runAt(later(20));
    expect(await erased(userId)).toBe(true);
  });

  it("never erases when the address is suppressed", async () => {
    const { email } = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    await prisma.emailSuppression.create({
      data: { email, reason: "HARD_BOUNCE" },
    });
    await runAt(NOW);
    await runAt(later(14));
    await spared();
    expect(await requestsAt(45)).toBe(1);
  });

  it.each(["held:pre-launch", "gave up"])(
    "never erases when it ended as %s",
    async (lastError) => {
      await runAt(NOW, false);
      await prisma.emailOutbox.update({
        where: { id: (await openingMail()).id },
        data: { status: "DEAD_LETTER", lastError },
      });
      await runAt(later(14));
      await spared();
      // The address may be fine, so the account is warned again after 30 days.
      expect(await requestsAt(40)).toBe(1);
      expect(await requestsAt(45)).toBe(2);
    },
  );

  it.each(["email.bounced", "email.complained"])(
    "never erases after %s in the 14 days",
    async (type) => {
      await runAt(NOW);
      const { resendId, recipient } = await openingMail();
      await prisma.emailEvent.create({
        data: {
          svixId: randomUUID(),
          resendId: resendId!,
          type,
          recipient,
          payload: {},
        },
      });
      await runAt(later(14));
      await spared();
      expect(await requestsAt(45)).toBe(1);
    },
  );

  it("gives up a warning still unsent after 7 days, and warns again 30 days later", async () => {
    await runAt(NOW, false);
    await runAt(later(6), false);
    expect(await requestOf(userId)).toMatchObject({ status: "PENDING" });
    await runAt(later(8), false);
    await spared();
    expect((await openingMail()).status).toBe("DEAD_LETTER");
    expect(await requestsAt(37)).toBe(1);
    expect(await requestsAt(39)).toBe(2);
  });

  it("never closes a request the person turned into their own deletion meanwhile", async () => {
    await runAt(NOW, false);
    await prisma.emailOutbox.update({
      where: { id: (await openingMail()).id },
      data: { status: "DEAD_LETTER", lastError: "gave up" },
    });
    meanwhile.run = () =>
      prisma.erasureRequest.updateMany({
        where: { userId, status: "PENDING" },
        data: { status: "IN_PROGRESS" },
      });
    await runAt(later(1));
    expect(await requestOf(userId)).toMatchObject({
      status: "IN_PROGRESS",
      completedAt: null,
    });
  });

  it("opens no new request the day after an admin refused one", async () => {
    await runAt(NOW);
    await prisma.erasureRequest.updateMany({
      where: { userId },
      data: { status: "REJECTED", completedAt: later(1) },
    });
    await runAt(later(2));
    expect(await prisma.erasureRequest.count({ where: { userId } })).toBe(1);
  });
});

it("keeps the mailed link working while money still moving puts the erasure off", async () => {
  const domain = await prisma.expertiseDomain.create({
    data: { name: `db-tier-${randomUUID()}` },
  });
  const { id: expertProfileId } = await prisma.expertProfile.create({
    data: { userId, domainId: domain.id, scheduleType: "WEEKLY" },
  });
  await prisma.expertPayout.create({
    data: {
      expertProfileId,
      provider: "RAZORPAY",
      amountPaise: BigInt(100_000),
      status: "PENDING",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
    },
  });
  await runAt(NOW);
  await runAt(later(14));

  const request = await requestOf(userId);
  expect(request).toMatchObject({
    status: "PENDING",
    notes: "Not erased: money is still moving",
    processAfter: later(21),
  });
  const [link] = await prisma.verification.findMany({
    where: { value: `${userId}:${request!.id}` },
  });
  expect(link.expiresAt).toEqual(later(21));
});

describe("beside the 30-day rule", () => {
  const leaveOrganisation = () =>
    prisma.orgMembership.deleteMany({ where: { userId } });
  const exists = async () =>
    (await prisma.user.count({ where: { id: userId } })) === 1;

  it("mails no account that rule covers, even while its turn has not come", async () => {
    await leaveOrganisation();
    provider.takesAt = NOW;
    await purgeUnverifiedUsers({ now: NOW, limit: 0 });
    expect(await exists()).toBe(true);
    expect(await requestOf(userId)).toBeNull();

    await runAt(NOW);
    expect(await exists()).toBe(false);
  });

  it("spares an account its owner kept for 12 months, also once nothing is attached", async () => {
    await runAt(NOW);
    for (const { text } of mail) {
      const token = /#token=([\w-]+)/.exec(text)?.[1];
      if (token) await keepAccountByLink(token);
    }
    expect(await requestOf(userId)).toMatchObject({ status: "WITHDRAWN" });
    await leaveOrganisation();

    await runAt(later(300));
    expect(await exists()).toBe(true);
    await runAt(later(370));
    expect(await exists()).toBe(false);
  });
});
