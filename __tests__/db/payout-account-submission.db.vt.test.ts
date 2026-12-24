/**
 * Every submission of payout details waits out the cooling-off and tells the
 * owner, on both rails, against real Postgres: adding, replacing, resubmitting
 * the same details, and the reverse penny drop. Only a payee's first account,
 * added before any money is owed, skips the wait.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import prisma from "../../lib/prisma";
import { seedHost } from "./booking/harness";
import { renderFault, stageFault } from "./booking/harness-edges.vt";

const mockSession = vi.hoisted(() => ({ user: { id: "" } }));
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
}));
vi.mock("../../lib/redis", async () => ({
  ...(await vi.importActual<typeof import("../../lib/redis")>(
    "../../lib/redis",
  )),
  acquireLock: async () => "token",
  releaseLock: async () => undefined,
}));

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

// RazorpayX answers identical details with the fund account it already has.
const mockFundAccounts = vi.hoisted(() => new Map<string, string>());
const mockValidations = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../../lib/payments/payouts/razorpay-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/razorpay-payouts")
  >("../../lib/payments/payouts/razorpay-payouts")),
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

/** The change notices staged for `userId`, those already read by {@link forgetNotices} left out. */
async function noticesTo(userId: string) {
  const rows = await prisma.emailOutbox.findMany({
    where: { emailType: "SECURITY_EVENT", deliveryUserId: userId },
    select: { id: true, status: true },
  });
  return rows.filter((row) => !readNotices.has(row.id));
}
const readNotices = new Set<string>();
async function forgetNotices(userId: string) {
  for (const { id } of await noticesTo(userId)) readNotices.add(id);
}

/** Runs `change` with the notice failing to write or to render. */
async function withNoticeFault<T>(
  fault: "write" | "render",
  change: () => Promise<T>,
): Promise<T> {
  if (fault === "write") stageFault.emailType = "SECURITY_EVENT";
  else renderFault.on = true;
  try {
    return await change();
  } finally {
    stageFault.emailType = null;
    renderFault.on = false;
  }
}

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
    expect(await noticesTo(userId)).toHaveLength(1);
  });

  it.each([
    ["a bank account", bank(LOOKALIKE)],
    ["a UPI id", upi("asha@okbank")],
  ])("a second one, %s, waits and tells the owner", async (_name, body) => {
    await addExpertAccount(bank(ACCOUNT));
    await forgetNotices(userId);
    expect((await addExpertAccount(body)).status).toBe(200);
    const [, second] = await accountsOf(expertProfileId);
    expect(second.isDefault).toBe(false);
    expectCoolingOff(second.payoutsAllowedFromAt);
    expect(await noticesTo(userId)).toHaveLength(1);
  });

  it.each([
    ["bank", bank(ACCOUNT)],
    ["UPI", upi("asha@okbank")],
  ])("the same %s details again wait on the one row", async (_name, body) => {
    const first = await addExpertAccount(body);
    await forgetNotices(userId);
    const again = await addExpertAccount(body);
    expect(again.status).toBe(200);
    expect(again.body.account.id).toBe(first.body.account.id);
    const rows = await accountsOf(expertProfileId);
    expect(rows).toHaveLength(1);
    expect(rows[0].isDefault).toBe(true);
    expectCoolingOff(rows[0].payoutsAllowedFromAt);
    expect(await noticesTo(userId)).toHaveLength(1);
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
    await forgetNotices(userId);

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
    expect(await noticesTo(userId)).toHaveLength(1);
  });

  it("a reverse penny drop of an account already saved waits on that row, once", async () => {
    await addExpertAccount(bank(ACCOUNT));
    const [saved] = await accountsOf(expertProfileId);
    await forgetNotices(userId);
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
    expect(await noticesTo(userId)).toHaveLength(1);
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

  it("an account whose notice cannot be written is not saved, and the retry saves both", async () => {
    const refused = await withNoticeFault("write", () =>
      addExpertAccount(bank(ACCOUNT)),
    );
    expect(refused.status).toBe(500);
    expect(await accountsOf(expertProfileId)).toEqual([]);
    expect(await noticesTo(userId)).toEqual([]);

    expect((await addExpertAccount(bank(ACCOUNT))).status).toBe(200);
    expect(await accountsOf(expertProfileId)).toHaveLength(1);
    expect(await noticesTo(userId)).toHaveLength(1);
  });

  it("a notice that cannot be rendered never stops the account, and leaves its trace", async () => {
    const saved = await withNoticeFault("render", () =>
      addExpertAccount(bank(ACCOUNT)),
    );
    expect(saved.status).toBe(200);
    expect(await accountsOf(expertProfileId)).toHaveLength(1);
    expect(await noticesTo(userId)).toMatchObject([{ status: "DEAD_LETTER" }]);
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

  const put = (accountNumber: string) =>
    PUT(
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
  async function submit(accountNumber: string) {
    expect((await put(accountNumber)).status).toBe(200);
    return prisma.organizationPayoutAccount.findUniqueOrThrow({
      where: { organizationId: orgId },
    });
  }

  it("the first account, before any money is owed, does not wait", async () => {
    const row = await submit(ACCOUNT);
    expect(row.payoutsAllowedFromAt).toBeNull();
    expect(row.status).toBe("VERIFIED");
    expect(await noticesTo(ownerId)).toHaveLength(1);
  });

  it.each([
    ["a different account with the same last four digits", LOOKALIKE],
    ["the same account", ACCOUNT],
  ])("%s waits and tells the owner", async (_name, next) => {
    const before = await submit(ACCOUNT);
    await forgetNotices(ownerId);
    const after = await submit(next);
    expectCoolingOff(after.payoutsAllowedFromAt);
    expect(after.version).toBeGreaterThan(before.version);
    expect(after.razorpayFundAccountId).toBe(
      mockFundAccounts.get(`cont_${orgId}:${next}`),
    );
    expect(await noticesTo(ownerId)).toHaveLength(1);
  });

  it("an account whose notice cannot be written is not changed", async () => {
    const before = await submit(ACCOUNT);
    await forgetNotices(ownerId);
    await expect(
      withNoticeFault("write", () => put(LOOKALIKE)),
    ).rejects.toThrow("outbox write failed");
    const after = await prisma.organizationPayoutAccount.findUniqueOrThrow({
      where: { organizationId: orgId },
    });
    expect(after.version).toBe(before.version);
    expect(await noticesTo(ownerId)).toEqual([]);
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
