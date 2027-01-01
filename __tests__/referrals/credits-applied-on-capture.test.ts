/**
 * @vitest-environment node
 *
 * Referral notices stage inside the transaction that moves the credit: the
 * bell is policy-filtered and formatted, one row per payment or referral, and
 * a credits-applied email rendered before the capture is staged, not re-rendered.
 */

import { beforeEach, expect, it, vi } from "vitest";
const mockUsers = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { user: { findMany: (...args: unknown[]) => mockUsers(...args) } },
}));
vi.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: vi.fn(),
}));
const mockRender = vi.hoisted(() =>
  vi.fn(async function () {
    return { html: "<p>x</p>", text: "x" };
  }),
);
vi.mock("../../lib/email/render", () => ({
  renderEmail: (...args: unknown[]) => mockRender(...(args as [])),
}));
vi.mock("../../lib/url", () => ({ getAppUrl: () => "http://localhost" }));

import {
  prepareCreditsAppliedEmail,
  readCreditsApplied,
  stageCreditsApplied,
  stageReferralReward,
} from "@/lib/referrals/referral-notify";

const people: Record<string, Record<string, unknown>> = {
  buyer: { id: "buyer", email: "buyer@example.com", name: "Buyer" },
  muted: {
    id: "muted",
    email: "muted@example.com",
    name: "Muted",
    notificationPreferences: {
      allNotifications: true,
      emailEnabled: true,
      inAppEnabled: false,
    },
  },
};
const findPeople = async (q: { where: { id: { in: string[] } } }) =>
  q.where.id.in.map((id) => people[id]).filter(Boolean);

function makeTx() {
  const bells: Record<string, unknown>[] = [];
  const emails: Record<string, unknown>[] = [];
  const tx = {
    user: { findMany: vi.fn(findPeople) },
    referralCreditUsage: {
      findMany: vi.fn(async () => [
        { originalAmountPaise: 3000 },
        { originalAmountPaise: 1500 },
      ]),
    },
    referralCredit: {
      findMany: vi.fn(async () => [{ remainingAmountPaise: 2500 }]),
    },
    notificationOutbox: {
      upsert: vi.fn(
        async (q: {
          where: { transactionId: string };
          create: Record<string, unknown>;
        }) => {
          const known = bells.find(
            (b) => b.transactionId === q.where.transactionId,
          );
          if (!known) bells.push(q.create);
          return { id: q.where.transactionId, ...(known ?? q.create) };
        },
      ),
    },
    emailOutbox: {
      create: vi.fn(async (q: { data: Record<string, unknown> }) => {
        emails.push(q.data);
        return { id: `fe_${emails.length}` };
      }),
      createManyAndReturn: vi.fn(
        async (q: {
          data: (Record<string, unknown> & { recipient: string })[];
        }) =>
          q.data.map((row) => {
            emails.push(row);
            return { id: `fe_${emails.length}`, recipient: row.recipient };
          }),
      ),
    },
    emailSuppression: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
  };
  return { tx, bells, emails };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUsers.mockImplementation(findPeople);
  process.env.EMAIL_DELIVERY_MODE = "live";
});

it("capture: what checkout redeemed, rendered before the transaction and only staged inside it", async () => {
  const { tx, bells, emails } = makeTx();
  const applied = await readCreditsApplied(tx as never, {
    userId: "buyer",
    paymentId: "pay_1",
    appointmentType: "CONSULTATION",
  });
  expect(applied).toMatchObject({
    creditsUsedPaise: 4500,
    remainingPaise: 2500,
  });
  const pre = await prepareCreditsAppliedEmail(applied!);
  mockRender.mockClear();

  await stageCreditsApplied(tx as never, applied!, pre);
  await stageCreditsApplied(tx as never, applied!, pre);

  expect(mockRender).not.toHaveBeenCalled();
  expect(bells).toEqual([
    expect.objectContaining({
      workflowId: "referral-credits-applied",
      recipients: ["buyer"],
      entityRef: "payment:pay_1",
      payload: expect.objectContaining({
        creditsUsed: "₹45.00",
        remainingCredits: "₹25.00",
      }),
    }),
  ]);
  expect(emails[0]).toMatchObject({
    emailType: "REFERRAL_CREDITS_APPLIED",
    entityRef: "payment:pay_1:referral-credits-applied",
  });
});

it("a payment that redeemed nothing stages nothing", async () => {
  const { tx } = makeTx();
  tx.referralCreditUsage.findMany.mockResolvedValueOnce([]);
  await expect(
    readCreditsApplied(tx as never, {
      userId: "buyer",
      paymentId: "pay_2",
      appointmentType: "CONSULTATION",
    }),
  ).resolves.toBeNull();
});

it("rewards: the bell is policy-filtered and keyed per referral; the email follows its own switch", async () => {
  const { tx, bells, emails } = makeTx();
  const reward = {
    kind: "BONUS_EARNED" as const,
    referralId: "ref_1",
    signedUpAt: new Date("2027-01-12T09:00:00Z"),
    counterpartyName: "Asha",
    amountPaise: 20_000,
  };
  await stageReferralReward(tx as never, { ...reward, userId: "buyer" });
  await stageReferralReward(tx as never, { ...reward, userId: "buyer" });
  await stageReferralReward(tx as never, { ...reward, userId: "muted" });

  expect(bells).toEqual([
    expect.objectContaining({
      workflowId: "referral-bonus-earned",
      recipients: ["buyer"],
      payload: expect.objectContaining({ bonusAmount: "₹200.00" }),
    }),
  ]);
  expect(emails.map((e) => e.recipient)).toContain("muted@example.com");
});

it("welcome: states the discount as a cap", async () => {
  const { tx, emails } = makeTx();
  await stageReferralReward(tx as never, {
    kind: "WELCOME_BONUS",
    userId: "buyer",
    referralId: "ref_2",
    signedUpAt: new Date("2027-01-12T09:00:00Z"),
    counterpartyName: "Asha",
    amountPaise: 15_000,
  });
  expect(emails[0]).toMatchObject({
    subject: "Welcome discount: up to ₹150.00 on an eligible first booking",
  });
});
