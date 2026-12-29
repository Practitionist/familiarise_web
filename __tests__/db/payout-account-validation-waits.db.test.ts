/**
 * What a payout account waits on, on both rails, through the real routes and webhook with RazorpayX faked:
 * an account takes only the answer of the validation it waits on, the bank's "no" is stored and shown after a
 * reload, "Check again" stops at its daily limit, and an administrator lists and reads the waits over a day old.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import prisma from "../../lib/prisma";
import { seedHost } from "./booking/harness";
import { seedUser } from "./seed";

const mockSession = vi.hoisted(() => ({ user: { id: "", role: "USER" } }));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => mockSession,
}));
vi.mock("../../lib/auth/step-up", () => ({
  requireFreshSession: () => null,
}));
const mockMember = vi.hoisted(() => ({ id: "" }));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: async () => ({
    org: { canHost: true, billingEmail: "billing@db-tier.example.invalid" },
    member: mockMember,
    session: mockSession,
  }),
  requireBackofficeSurface: async () => ({ session: mockSession }),
}));
vi.mock("../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./booking/harness-edges")>(
      "./booking/harness-edges",
    )
  ).markupEmailMock(),
);
/** What the daily limit of "Check again" answers, and the accounts it was asked about. */
const mockLimit = vi.hoisted(() => ({
  left: 100,
  resetAt: 0,
  asked: [] as string[],
}));
vi.mock("../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../lib/rate-limit")>(
    "../../lib/rate-limit",
  )),
  payoutAccountCheckLimiter: {
    limit: async (accountId: string) => {
      mockLimit.asked.push(accountId);
      mockLimit.left -= 1;
      return {
        success: mockLimit.left >= 0,
        remaining: Math.max(mockLimit.left, 0),
        reset: mockLimit.resetAt,
      };
    },
  },
}));

type BankAnswer = "valid" | "invalid" | "unknown";
/** The bank's answer to the next validations, in order; none left means it answers later. */
const mockAnswers = vi.hoisted(() => [] as (BankAnswer | "error")[]);
const mockStarted = vi.hoisted(() => [] as string[]);
/** What reading a validation back says, by its id, or for every other id. */
const mockReads = vi.hoisted(() => new Map<string, BankAnswer | "error">());
const mockOtherReads = vi.hoisted(() => ({ answer: "unknown" as BankAnswer }));
vi.mock("../../lib/payments/payouts/razorpay-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/razorpay-payouts")
  >("../../lib/payments/payouts/razorpay-payouts")),
  isRazorpayPayoutsConfigured: () => true,
  // RazorpayX answers identical details with the contact and the fund account it already has.
  getRazorpayPayoutsService: () => ({
    createContact: async (request: { referenceId: string }) => ({
      id: `cont_${request.referenceId}`,
    }),
    createFundAccount: async (request: { contactId: string }) => ({
      id: `fa_${request.contactId}`,
    }),
    validateBankAccount: async () => {
      const id = `fav_${randomUUID().slice(0, 18)}`;
      const answer = mockAnswers.shift() ?? "unknown";
      if (answer === "error") throw new Error("RazorpayX is unreachable");
      mockStarted.push(id);
      return {
        id,
        status: answer === "unknown" ? "created" : "completed",
        accountStatus: answer,
        registeredName: answer === "valid" ? "Asha Rao" : null,
      };
    },
    fetchFundAccountValidation: async (id: string) => {
      const answer = mockReads.get(id) ?? mockOtherReads.answer;
      if (answer === "error") throw new Error("RazorpayX is unreachable");
      return {
        id,
        status: answer === "unknown" ? "created" : "completed",
        accountStatus: answer,
        registeredName: answer === "valid" ? "Asha Rao" : null,
      };
    },
  }),
}));

import {
  GET as listWaits,
  POST as readWait,
} from "../../app/api/admin/payout-accounts/validation-waits/route";
import { PATCH as changeAccount } from "../../app/api/expert/payout-accounts/[id]/route";
import { POST as addAccount } from "../../app/api/expert/payout-accounts/route";
import { PUT as saveOrgAccount } from "../../app/api/organizations/[orgId]/payout-account/route";
import { readExpertPayoutSetup } from "../../lib/data/expert-payout-setup";
import { handleFundAccountValidationWebhook } from "../../lib/payments/payouts/reverse-penny-drop";
import { newValidationReservation } from "../../lib/payments/payouts/validation-reservation";
import { validationWaitsSchema } from "../../schemas/backoffice/payout-accounts";

const HOUR_MS = 3_600_000;
const latest = () => mockStarted[mockStarted.length - 1];
const request = (method: string, body: unknown) =>
  new NextRequest("http://localhost/api", {
    method,
    body: JSON.stringify(body),
  });

/** RazorpayX's webhook for one validation; `fundAccountId` null is the event that names no fund account. */
const webhook = (
  validationId: string,
  answer: "valid" | "failed",
  fundAccountId: string | null,
) =>
  handleFundAccountValidationWebhook(
    answer === "valid"
      ? "fund_account.validation.completed"
      : "fund_account.validation.failed",
    {
      id: validationId,
      status: answer === "valid" ? "completed" : "failed",
      ...(fundAccountId ? { fund_account: { id: fundAccountId } } : {}),
      ...(answer === "valid"
        ? {
            validation_results: {
              account_status: "active" as const,
              registered_name: "Asha Rao",
            },
          }
        : {}),
    },
  );

let expert = { userId: "", expertProfileId: "" };
let orgId = "";
beforeEach(async () => {
  mockAnswers.length = 0;
  mockReads.clear();
  mockOtherReads.answer = "unknown";
  Object.assign(mockLimit, {
    left: 100,
    resetAt: Date.now() + HOUR_MS,
    asked: [],
  });
  expert = await seedHost();
  mockSession.user = { id: expert.userId, role: "USER" };
  const org = await prisma.organization.create({
    data: { name: "Acme Studio", slug: `waits-${randomUUID()}` },
  });
  orgId = org.id;
  const member = await prisma.orgMembership.create({
    data: {
      organizationId: orgId,
      userId: expert.userId,
      role: "OWNER",
      status: "ACTIVE",
    },
  });
  mockMember.id = member.id;
});

const orgAccount = () =>
  prisma.organizationPayoutAccount.findUniqueOrThrow({
    where: { organizationId: orgId },
  });
/** The organisation saves its bank details; the bank answers as queued. */
async function saveOrg() {
  const res = await saveOrgAccount(
    request("PUT", {
      accountHolderName: "Acme Studio",
      accountNumber: "111122223333",
      bankName: "HDFC Bank",
      ifscCode: "HDFC0000001",
    }),
    { params: Promise.resolve({ orgId }) },
  );
  expect(res.status).toBe(200);
  return orgAccount();
}

async function addExpertAccount(): Promise<string> {
  const res = await addAccount(
    request("POST", {
      accountType: "BANK_ACCOUNT",
      accountHolderName: "Asha Rao",
      accountNumber: "111122224417",
      bankName: "HDFC Bank",
      ifscCode: "HDFC0000001",
    }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { account: { id: string } }).account.id;
}
const expertAccount = (id: string) =>
  prisma.payoutAccount.findUniqueOrThrow({ where: { id } });
const checkAgain = (id: string) =>
  changeAccount(request("PATCH", { action: "reverify" }), {
    params: Promise.resolve({ id }),
  });
/** The account as the Get paid page reads it on a fresh load. */
const onThePage = async (id: string) =>
  (await readExpertPayoutSetup(expert.expertProfileId)).accounts.find(
    (a) => a.id === id,
  );

describe("an organisation's account takes only the answer it waits on", () => {
  it("the bank's first check answers valid after its second said no: the account stays refused", async () => {
    await saveOrg();
    const first = latest();
    mockAnswers.push("invalid");
    const refused = await saveOrg();
    expect(refused.status).toBe("FAILED_VERIFICATION");
    expect(latest()).not.toBe(first);

    await webhook(first, "valid", refused.razorpayFundAccountId);

    expect(await orgAccount()).toMatchObject({
      status: "FAILED_VERIFICATION",
      verifiedAt: null,
      pendingValidationId: null,
    });
  });

  it("two checks still open: the older answer writes nothing, the newer one is written once", async () => {
    await saveOrg();
    const older = latest();
    const waiting = await saveOrg();
    const newer = latest();
    expect(waiting).toMatchObject({
      status: "PENDING_VERIFICATION",
      pendingValidationId: newer,
      pendingValidationAt: expect.any(Date),
    });

    await webhook(older, "valid", waiting.razorpayFundAccountId);
    expect((await orgAccount()).status).toBe("PENDING_VERIFICATION");

    await webhook(newer, "failed", waiting.razorpayFundAccountId);
    await webhook(newer, "valid", waiting.razorpayFundAccountId);
    expect(await orgAccount()).toMatchObject({
      status: "FAILED_VERIFICATION",
      verifiedAt: null,
      pendingValidationId: null,
      pendingValidationAt: null,
    });
  });

  it("the awaited validation answers valid by webhook, by the first answer, or before the wait was saved", async () => {
    const waiting = await saveOrg();
    await webhook(latest(), "valid", waiting.razorpayFundAccountId);
    expect(await orgAccount()).toMatchObject({
      status: "VERIFIED",
      verifiedAt: expect.any(Date),
      pendingValidationId: null,
    });

    mockAnswers.push("valid");
    expect((await saveOrg()).status).toBe("VERIFIED");

    // The webhook came and went before the wait was saved: the one read after it finds the answer.
    mockOtherReads.answer = "valid";
    expect((await saveOrg()).status).toBe("VERIFIED");
  });

  it("a failed check that names no fund account still ends the wait", async () => {
    await saveOrg();
    await webhook(latest(), "failed", null);
    expect((await orgAccount()).status).toBe("FAILED_VERIFICATION");
  });
});

describe("the bank's no on an expert's account", () => {
  it.each([
    ["naming the fund account", true],
    ["naming no fund account", false],
  ])(
    "that arrives by webhook alone, %s, ends the wait and shows after a reload",
    async (_name, named) => {
      const id = await addExpertAccount();
      const awaited = latest();
      expect(await expertAccount(id)).toMatchObject({
        pendingValidationId: awaited,
        pendingValidationAt: expect.any(Date),
      });
      expect(await onThePage(id)).toMatchObject({ bankRefused: false });
      const { razorpayFundAccId } = await expertAccount(id);

      await webhook(awaited, "failed", named ? razorpayFundAccId : null);

      expect(await expertAccount(id)).toMatchObject({
        isVerified: false,
        pendingValidationId: null,
        pendingValidationAt: null,
        validationFailedAt: expect.any(Date),
      });
      expect(await onThePage(id)).toMatchObject({ bankRefused: true });
    },
  );

  it("shows until a new check starts, comes back when a bank error leaves no newer answer, and goes on a yes", async () => {
    mockAnswers.push("invalid");
    const id = await addExpertAccount();
    expect(await onThePage(id)).toMatchObject({ bankRefused: true });

    mockAnswers.push("error");
    expect((await checkAgain(id)).status).toBe(502);
    expect(await onThePage(id)).toMatchObject({ bankRefused: true });

    mockAnswers.push("unknown");
    expect((await checkAgain(id)).status).toBe(200);
    expect(await onThePage(id)).toMatchObject({ bankRefused: false });

    await webhook(
      latest(),
      "valid",
      (await expertAccount(id)).razorpayFundAccId,
    );
    expect(await expertAccount(id)).toMatchObject({
      validationFailedAt: null,
      nameCheck: "AWAITING_PAN_NAME",
    });
  });
});

it("a fourth Check again in a day is refused with when to try again, and starts no validation", async () => {
  const id = await addExpertAccount();
  mockLimit.left = 3;
  mockLimit.resetAt = Date.now() + 7 * HOUR_MS - 60_000;
  for (let press = 0; press < 3; press++) {
    expect((await checkAgain(id)).status).toBe(200);
  }
  const before = await expertAccount(id);
  const started = mockStarted.length;

  const refused = await checkAgain(id);

  expect(refused.status).toBe(429);
  expect(await refused.json()).toMatchObject({
    code: "PAYOUT_ACCOUNT_CHECK_LIMIT",
    error:
      "You can check an account 3 times a day, and this one has been checked 3 times. Try again in 7 hours.",
  });
  expect(mockStarted).toHaveLength(started);
  expect(mockLimit.asked).toEqual([id, id, id, id]);
  expect((await expertAccount(id)).pendingValidationId).toBe(
    before.pendingValidationId,
  );
});

it("only the press that asks the bank counts towards the day, not the ones that lose to it", async () => {
  const id = await addExpertAccount();
  mockLimit.left = 3;
  mockLimit.asked.length = 0;
  const started = mockStarted.length;

  const statuses = (
    await Promise.all([checkAgain(id), checkAgain(id), checkAgain(id)])
  ).map((res) => res.status);

  expect(statuses).toContain(200);
  expect(mockLimit.asked).toHaveLength(mockStarted.length - started);
});

describe("the waits an administrator lists", () => {
  const longAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS);
  const asAdmin = async () => {
    const admin = await seedUser("ADMIN");
    mockSession.user = { id: admin.userId, role: "ADMIN" };
    return admin.userId;
  };
  async function page(number: number, limit = 100) {
    const res = await listWaits(
      new NextRequest(`http://localhost/api?page=${number}&limit=${limit}`),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    return { text, ...validationWaitsSchema.parse(JSON.parse(text)) };
  }
  async function everyWait(limit = 100) {
    const all = [];
    for (let number = 1; ; number++) {
      const { waits, total } = await page(number, limit);
      all.push(...waits);
      if (waits.length === 0) return { all, total };
    }
  }
  const read = (payee: "EXPERT" | "ORG", payoutAccountId: string) =>
    readWait(
      request("POST", {
        payee,
        payoutAccountId,
        reason: "No answer for a day",
      }),
      { params: Promise.resolve({}) },
    );
  /** One account of each kind whose wait began `hours` ago. */
  async function waitingSince(hours: number) {
    const expertId = await addExpertAccount();
    await prisma.payoutAccount.update({
      where: { id: expertId },
      data: { pendingValidationAt: longAgo(hours) },
    });
    const expertWaits = latest();
    const org = await saveOrg();
    await prisma.organizationPayoutAccount.update({
      where: { id: org.id },
      data: { pendingValidationAt: longAgo(hours) },
    });
    return { expertId, expertWaits, orgAccountId: org.id, orgWaits: latest() };
  }

  it("lists both kinds once each, oldest wait first across pages, and no wait under a day", async () => {
    const old = await waitingSince(30);
    const userId = expert.userId;
    const oldOrg = orgId;
    // A failed "Check again" writes the account and keeps the wait's own start.
    mockAnswers.push("error");
    expect((await checkAgain(old.expertId)).status).toBe(502);
    expert = await seedHost();
    mockSession.user = { id: expert.userId, role: "USER" };
    const fresh = await addExpertAccount();
    await asAdmin();

    const { all, total } = await everyWait(1);

    expect(all).toHaveLength(total);
    expect(new Set(all.map((w) => w.payoutAccountId)).size).toBe(total);
    const times = all.map((w) => Date.parse(w.waitingSince));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(all.map((w) => w.payoutAccountId)).not.toContain(fresh);
    expect(all.find((w) => w.payoutAccountId === old.expertId)).toMatchObject({
      payee: "EXPERT",
      payeeId: userId,
      bankName: "HDFC Bank",
      last4: "4417",
    });
    expect(
      all.find((w) => w.payoutAccountId === old.orgAccountId),
    ).toMatchObject({
      payee: "ORG",
      payeeId: oldOrg,
      name: "Acme Studio",
      last4: "3333",
    });
    const { text } = await page(1);
    expect(text).not.toContain("11112222");
    expect(text).not.toMatch(/fav_|fa_|cont_/);
  });

  it("reading a wait again writes the bank's answer on either rail, with one ops log row each", async () => {
    const old = await waitingSince(30);
    const adminId = await asAdmin();
    mockReads.set(old.expertWaits, "invalid");
    mockReads.set(old.orgWaits, "valid");

    const expertRead = await read("EXPERT", old.expertId);
    const orgRead = await read("ORG", old.orgAccountId);

    expect(await expertRead.json()).toMatchObject({ answer: "NO" });
    expect(await orgRead.json()).toMatchObject({ answer: "YES" });
    expect((await expertAccount(old.expertId)).validationFailedAt).toEqual(
      expect.any(Date),
    );
    expect((await orgAccount()).status).toBe("VERIFIED");
    const rows = await prisma.opsActionLog.findMany({
      where: { actorUserId: adminId },
      orderBy: { createdAt: "asc" },
    });
    expect(
      rows.map(({ action, targetKind, targetId, surface }) => ({
        action,
        targetKind,
        targetId,
        surface,
      })),
    ).toEqual([
      {
        action: "payoutAccount.validation.read",
        targetKind: "PayoutAccount",
        targetId: old.expertId,
        surface: "payouts.manage",
      },
      {
        action: "payoutAccount.validation.read",
        targetKind: "OrganizationPayoutAccount",
        targetId: old.orgAccountId,
        surface: "payouts.manage",
      },
    ]);
    // Neither waits any more, so a second read has nothing to ask about.
    expect((await read("EXPERT", old.expertId)).status).toBe(409);
  });

  it("no answer yet, no answer from RazorpayX, and a check that never reached it each say so and change nothing", async () => {
    const old = await waitingSince(30);
    await asAdmin();
    const waiting = await read("EXPERT", old.expertId);
    expect(await waiting.json()).toMatchObject({ answer: "NOT_YET" });

    mockReads.set(old.expertWaits, "error");
    const unread = await read("EXPERT", old.expertId);
    expect(unread.status).toBe(502);
    expect((await expertAccount(old.expertId)).pendingValidationId).toBe(
      old.expertWaits,
    );

    await prisma.payoutAccount.update({
      where: { id: old.expertId },
      data: { pendingValidationId: newValidationReservation(longAgo(30)) },
    });
    const neverSent = await read("EXPERT", old.expertId);
    expect(neverSent.status).toBe(409);
    expect(await neverSent.json()).toMatchObject({ code: "CHECK_NEVER_SENT" });
  });
});
