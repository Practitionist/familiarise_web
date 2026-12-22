/**
 * Every submission of payout details waits out the cooling-off and tells the
 * owner, on both rails, against real Postgres: adding, replacing, resubmitting
 * the same details, and the reverse penny drop. Only a payee's first account,
 * added before any money is owed, skips the wait.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import prisma from "../../lib/prisma";
import { seedHost } from "./booking/harness";

const mockSession = { user: { id: "" } };
jest.mock("../../lib/auth-server", () => ({
  getSession: async () => mockSession,
}));
jest.mock("../../lib/auth/step-up", () => ({
  requireFreshSession: () => null,
}));
const mockMember = { id: "" };
jest.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: async () => ({
    org: { canHost: true, billingEmail: "billing@db-tier.example.invalid" },
    member: mockMember,
    session: mockSession,
  }),
}));
jest.mock("../../lib/redis", () => ({
  ...jest.requireActual("../../lib/redis"),
  acquireLock: async () => "token",
  releaseLock: async () => undefined,
}));

const mockNotice = jest.fn(async (_args: unknown) => undefined);
jest.mock("../../lib/email/senders/security", () => ({
  sendSecurityNoticeEmail: (args: unknown) => mockNotice(args),
}));

// RazorpayX answers identical details with the fund account it already has.
const mockFundAccounts = new Map<string, string>();
const mockValidations = new Map<string, unknown>();
jest.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  ...jest.requireActual("../../lib/payments/payouts/razorpay-payouts"),
  isRazorpayPayoutsConfigured: () => true,
  getRazorpayPayoutsService: () => ({
    createContact: async (request: { referenceId: string }) => ({
      id: `cont_${request.referenceId}`,
    }),
    createFundAccount: async (request: {
      contactId: string;
      bankAccount?: { accountNumber: string };
      vpa?: { address: string };
    }) => {
      const key = `${request.contactId}:${request.bankAccount?.accountNumber ?? request.vpa?.address}`;
      const id = mockFundAccounts.get(key) ?? `fa_${key}`;
      mockFundAccounts.set(key, id);
      return { id };
    },
    validateBankAccount: async () => ({
      status: "completed",
      accountStatus: "valid",
    }),
    fetchFundAccountValidation: async (id: string) => mockValidations.get(id),
  }),
}));

import { POST } from "../../app/api/consultant/payout-accounts/route";
import { PUT } from "../../app/api/organizations/[orgId]/payout-account/route";
import { settleReversePennyDrop } from "../../lib/payments/payouts/reverse-penny-drop";
import { PAYOUT_ACCOUNT_COOLING_OFF_MS } from "../../lib/payments/payouts/payout-requirements";

/** Two accounts at one branch whose numbers end in the same four digits. */
const ACCOUNT = "111122223333";
const LOOKALIKE = "999988883333";
const IFSC = "HDFC0000001";

const bank = (accountNumber: string) => ({
  accountType: "BANK_ACCOUNT",
  accountHolderName: "Asha Rao",
  accountNumber,
  ifscCode: IFSC,
});
const upi = (upiId: string) => ({
  accountType: "UPI",
  accountHolderName: "Asha Rao",
  upiId,
});

async function addExpertAccount(body: Record<string, string>) {
  const res = await POST(
    new NextRequest("http://localhost/api/consultant/payout-accounts", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: await res.json() };
}

/** A validation RazorpayX has completed for the account behind the payee's UPI app. */
function provenBy(expertProfileId: string, accountNumber: string): string {
  const id = `fav_${randomUUID().slice(0, 12)}`;
  mockValidations.set(id, {
    id,
    status: "completed",
    referenceId: expertProfileId,
    accountStatus: "valid",
    registeredName: "Asha Rao",
    bankAccount: { accountNumber, ifsc: IFSC, bankName: "HDFC Bank" },
  });
  return id;
}

async function settle(expertProfileId: string, accountNumber: string) {
  return settleReversePennyDrop(
    expertProfileId,
    provenBy(expertProfileId, accountNumber),
  );
}

const accountsOf = (expertProfileId: string) =>
  prisma.payoutAccount.findMany({
    where: { expertProfileId },
    orderBy: { createdAt: "asc" },
  });

function expectCoolingOff(at: Date | null | undefined) {
  const left = (at?.getTime() ?? 0) - Date.now();
  expect(left).toBeGreaterThan(PAYOUT_ACCOUNT_COOLING_OFF_MS - 60_000);
  expect(left).toBeLessThanOrEqual(PAYOUT_ACCOUNT_COOLING_OFF_MS);
}

const noticesTo = (userId: string) =>
  mockNotice.mock.calls.filter(
    ([args]) => (args as { userId: string }).userId === userId,
  );

beforeEach(() => jest.clearAllMocks());

describe("an expert's payout account", () => {
  let expertProfileId = "";
  let userId = "";
  beforeEach(async () => {
    ({ expertProfileId, userId } = await seedHost());
    mockSession.user.id = userId;
  });

  it("the first account, before any money is owed, does not wait", async () => {
    expect((await addExpertAccount(bank(ACCOUNT))).status).toBe(200);
    const [only] = await accountsOf(expertProfileId);
    expect(only).toMatchObject({ isDefault: true, payoutsAllowedFromAt: null });
    expect(noticesTo(userId)).toHaveLength(1);
  });

  it.each([
    ["a bank account", bank(LOOKALIKE)],
    ["a UPI id", upi("asha@okbank")],
  ])("a second one, %s, waits and tells the owner", async (_name, body) => {
    await addExpertAccount(bank(ACCOUNT));
    mockNotice.mockClear();
    expect((await addExpertAccount(body)).status).toBe(200);
    const [, second] = await accountsOf(expertProfileId);
    expect(second.isDefault).toBe(false);
    expectCoolingOff(second.payoutsAllowedFromAt);
    expect(noticesTo(userId)).toHaveLength(1);
  });

  it.each([
    ["bank", bank(ACCOUNT)],
    ["UPI", upi("asha@okbank")],
  ])("the same %s details again wait on the one row", async (_name, body) => {
    const first = await addExpertAccount(body);
    mockNotice.mockClear();
    const again = await addExpertAccount(body);
    expect(again.status).toBe(200);
    expect(again.body.account.id).toBe(first.body.account.id);
    const rows = await accountsOf(expertProfileId);
    expect(rows).toHaveLength(1);
    expect(rows[0].isDefault).toBe(true);
    expectCoolingOff(rows[0].payoutsAllowedFromAt);
    expect(noticesTo(userId)).toHaveLength(1);
  });

  it("two first accounts at once leave one default, and the other waits", async () => {
    const answers = await Promise.all([
      addExpertAccount(bank(ACCOUNT)),
      addExpertAccount(bank(LOOKALIKE)),
    ]);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    const rows = await accountsOf(expertProfileId);
    expect(rows.filter((r) => r.isDefault)).toHaveLength(1);
    expectCoolingOff(rows.find((r) => !r.isDefault)?.payoutsAllowedFromAt);
  });

  it("a reverse penny drop answers for the account that paid, not one that looks like it", async () => {
    await addExpertAccount(bank(ACCOUNT));
    const [first] = await accountsOf(expertProfileId);
    mockNotice.mockClear();

    const outcome = await settle(expertProfileId, LOOKALIKE);

    const rows = await accountsOf(expertProfileId);
    expect(rows).toHaveLength(2);
    expect(outcome).toMatchObject({
      status: "verified",
      account: { id: rows[1].id },
    });
    expect(rows[1].id).not.toBe(first.id);
    expect(rows[1].razorpayFundAccId).not.toBe(first.razorpayFundAccId);
    expectCoolingOff(rows[1].payoutsAllowedFromAt);
    expect(noticesTo(userId)).toHaveLength(1);
  });

  it("a reverse penny drop of an account already saved waits on that row, once", async () => {
    await addExpertAccount(bank(ACCOUNT));
    const [saved] = await accountsOf(expertProfileId);
    mockNotice.mockClear();
    const validationId = provenBy(expertProfileId, ACCOUNT);

    const outcome = await settleReversePennyDrop(expertProfileId, validationId);

    expect(outcome).toMatchObject({
      status: "verified",
      account: {
        id: saved.id,
        isVerified: false,
        nameCheck: "AWAITING_PAN_NAME",
      },
    });
    const [row, ...rest] = await accountsOf(expertProfileId);
    expect(rest).toEqual([]);
    expectCoolingOff(row.payoutsAllowedFromAt);

    // A second poll of the settled validation is not another submission.
    await settleReversePennyDrop(expertProfileId, validationId);
    const [after] = await accountsOf(expertProfileId);
    expect(after.payoutsAllowedFromAt).toEqual(row.payoutsAllowedFromAt);
    expect(noticesTo(userId)).toHaveLength(1);
  });

  it("a reverse penny drop replaces an unverified default and waits", async () => {
    await prisma.payoutAccount.create({
      data: { expertProfileId, provider: "RAZORPAY", isDefault: true },
    });
    await settle(expertProfileId, ACCOUNT);
    const rows = await accountsOf(expertProfileId);
    expect(rows.map((r) => r.isDefault)).toEqual([false, true]);
    expectCoolingOff(rows[1].payoutsAllowedFromAt);
  });

  it("a frozen payee's new account is frozen too", async () => {
    await addExpertAccount(bank(ACCOUNT));
    await prisma.payoutAccount.updateMany({
      where: { expertProfileId },
      data: { payoutsFrozenAt: new Date() },
    });
    await addExpertAccount(bank(LOOKALIKE));
    const [, second] = await accountsOf(expertProfileId);
    expect(second.payoutsFrozenAt).not.toBeNull();
  });
});

describe("an organisation's payout account", () => {
  let orgId = "";
  let ownerId = "";
  beforeEach(async () => {
    const owner = await seedHost();
    ownerId = owner.userId;
    const org = await prisma.organization.create({
      data: {
        name: "Payout org",
        slug: `payout-${randomUUID()}`,
        status: "ACTIVE",
      },
    });
    orgId = org.id;
    const member = await prisma.orgMembership.create({
      data: {
        organizationId: orgId,
        userId: ownerId,
        role: "OWNER",
        status: "ACTIVE",
      },
    });
    mockMember.id = member.id;
  });

  async function submit(accountNumber: string) {
    const res = await PUT(
      new NextRequest("http://localhost/api", {
        method: "PUT",
        body: JSON.stringify({
          accountHolderName: "Acme Studio",
          accountNumber,
          bankName: "HDFC",
          ifscCode: IFSC,
        }),
      }),
      { params: Promise.resolve({ orgId }) },
    );
    expect(res.status).toBe(200);
    return prisma.organizationPayoutAccount.findUniqueOrThrow({
      where: { organizationId: orgId },
    });
  }

  it("the first account, before any money is owed, does not wait", async () => {
    const row = await submit(ACCOUNT);
    expect(row.payoutsAllowedFromAt).toBeNull();
    expect(row.status).toBe("VERIFIED");
    expect(noticesTo(ownerId)).toHaveLength(1);
  });

  it.each([
    ["a different account with the same last four digits", LOOKALIKE],
    ["the same account", ACCOUNT],
  ])("%s waits and tells the owner", async (_name, next) => {
    const before = await submit(ACCOUNT);
    mockNotice.mockClear();
    const after = await submit(next);
    expectCoolingOff(after.payoutsAllowedFromAt);
    expect(after.version).toBeGreaterThan(before.version);
    expect(after.razorpayFundAccountId).toBe(
      mockFundAccounts.get(`cont_${orgId}:${next}`),
    );
    expect(noticesTo(ownerId)).toHaveLength(1);
  });

  it("two first accounts at once: the one that stands waits", async () => {
    await Promise.all([submit(ACCOUNT), submit(LOOKALIKE)]);
    const row = await prisma.organizationPayoutAccount.findUniqueOrThrow({
      where: { organizationId: orgId },
    });
    expect(row.payoutsAllowedFromAt).not.toBeNull();
    expectCoolingOff(row.payoutsAllowedFromAt);
  });
});
