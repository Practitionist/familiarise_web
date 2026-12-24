/**
 * What the real erasure leaves on an expert's payout accounts, on Postgres: an administrator's
 * free-text reason reads "Erased" while the decision stays, and a bank answer that arrives
 * afterwards (RazorpayX's late `fund_account.validation.completed`, or a reverify's synchronous
 * reply) writes nothing back, nor can new payout details be saved for the erased expert, and an
 * add that commits while the erasure waits for it is scrubbed with the rest.
 */
import { beforeAll, expect, it, vi } from "vitest";
import { mockRazorpayX } from "../fixtures/erasure-vendors-succeed.vt";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import prisma from "../../lib/prisma";
import {
  offboardPaymentVendors,
  scrubUser,
} from "../../lib/compliance/erasure/scrub-user";
import {
  handleFundAccountValidationWebhook,
  settleReversePennyDrop,
} from "../../lib/payments/payouts/reverse-penny-drop";
import {
  recordAccountValidation,
  saveExpertPayoutAccount,
} from "../../lib/payments/payouts/payout-account-change";

const mockSession = vi.hoisted(() => ({
  user: { id: "", role: "USER" },
  session: {},
}));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => mockSession,
}));
vi.mock("../../lib/auth/step-up", () => ({
  requireFreshSession: () => null,
}));
vi.mock("../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./booking/harness-edges.vt")>(
      "./booking/harness-edges.vt",
    )
  ).markupEmailMock(),
);
vi.mock("../../lib/redis", async () => ({
  ...(await vi.importActual<typeof import("../../lib/redis")>(
    "../../lib/redis",
  )),
  acquireLock: async () => "token",
  releaseLock: async () => undefined,
}));

beforeAll(() => assertDisposableDatabase());
import { NextRequest } from "next/server";
import { POST as addAccount } from "../../app/api/consultant/payout-accounts/route";
import { seedHost } from "./booking/harness";
import { assertDisposableDatabase } from "./guard";
import { seedUser } from "./seed";

it("a validation answered after the erasure leaves the erased account's bank fields empty", async () => {
  const host = await seedHost();
  await prisma.expertTaxInfo.create({
    data: {
      expertProfileId: host.expertProfileId,
      panLast4: "234F",
      panHolderName: "Asha Rao",
      isPanVerified: true,
    },
  });
  const fundAccountId = `fa_${randomUUID()}`;
  const validationId = `fav_${randomUUID().slice(0, 14)}`;
  const account = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "UPI",
      upiId: "asha@upi",
      razorpayFundAccId: fundAccountId,
      pendingValidationId: validationId,
    },
  });

  await scrubUser(prisma, host.userId, { selfService: true });
  await handleFundAccountValidationWebhook(
    "fund_account.validation.completed",
    {
      id: validationId,
      status: "completed",
      reference_id: host.expertProfileId,
      fund_account: {
        id: fundAccountId,
        account_type: "vpa",
        vpa: { address: "asha@upi" },
      },
      validation_results: {
        account_status: "active",
        registered_name: "Asha Rao",
      },
    },
  );

  expect(
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id: account.id },
      select: {
        upiId: true,
        bankRegisteredName: true,
        nameCheck: true,
        isVerified: true,
      },
    }),
  ).toEqual({
    upiId: null,
    bankRegisteredName: null,
    nameCheck: null,
    isVerified: false,
  });
});

it("an administrator's reason on an erased expert's account reads Erased, and the decision stays", async () => {
  const host = await seedHost();
  const { userId: adminId } = await seedUser("ADMIN");
  const decidedAt = new Date("2026-12-01T10:00:00Z");
  const approved = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_${randomUUID()}`,
      bankRegisteredName: "R KUMAR",
      nameMatchScore: 75,
      fundAccountValidationId: `fav_${randomUUID().slice(0, 12)}`,
      nameCheck: "APPROVED",
      isVerified: true,
      nameDecidedById: adminId,
      nameDecidedAt: decidedAt,
      nameDecisionReason: "R KUMAR is Rajesh Kumar, checked by phone",
    },
  });
  const unchecked = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_${randomUUID()}`,
    },
  });

  await scrubUser(prisma, host.userId, { selfService: true });

  const decision = {
    nameCheck: true,
    isVerified: true,
    nameMatchScore: true,
    nameDecidedById: true,
    nameDecidedAt: true,
    nameDecisionReason: true,
  } as const;
  expect(
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id: approved.id },
      select: decision,
    }),
  ).toEqual({
    nameCheck: "APPROVED",
    isVerified: true,
    nameMatchScore: 75,
    nameDecidedById: adminId,
    nameDecidedAt: decidedAt,
    nameDecisionReason: "Erased",
  });
  expect(
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id: unchecked.id },
      select: { nameDecisionReason: true },
    }),
  ).toEqual({ nameDecisionReason: null });
});

it("a reverify's synchronous answer that lands after the erasure writes nothing back", async () => {
  const host = await seedHost();
  // The account as a reverify leaves it while the bank is asked: no answer yet.
  const account = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      accountHolderName: "Asha Rao",
      accountNumberLast4: "4321",
      razorpayFundAccId: `fa_${randomUUID()}`,
    },
  });

  await scrubUser(prisma, host.userId, { selfService: true });
  const written = await recordAccountValidation(
    host.expertProfileId,
    { id: account.id, nameCheck: null },
    { valid: true, registeredName: "ASHA RAO" },
  );

  expect(written).toBe(0);
  expect(
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id: account.id },
      select: { bankRegisteredName: true, nameCheck: true },
    }),
  ).toEqual({ bankRegisteredName: null, nameCheck: null });
});

it("no payout details are saved for an expert erased while they were on the way", async () => {
  const host = await seedHost();
  await scrubUser(prisma, host.userId, { selfService: true });

  await expect(
    saveExpertPayoutAccount({
      expertProfileId: host.expertProfileId,
      payeeUserId: host.userId,
      details: {
        provider: "RAZORPAY",
        accountType: "BANK_ACCOUNT",
        accountHolderName: "Asha Rao",
        accountNumberLast4: "4321",
        ifscCode: "HDFC0000001",
        razorpayFundAccId: `fa_${randomUUID()}`,
      },
      validation: { valid: true, registeredName: "ASHA RAO" },
      replacesUnverifiedDefault: false,
    }),
  ).rejects.toMatchObject({ code: "EXPERT_ERASED" });
  expect(
    await prisma.payoutAccount.count({
      where: { expertProfileId: host.expertProfileId },
    }),
  ).toBe(0);
});

it("an add that holds the expert's payout lock when the erasure starts is scrubbed with the rest", async () => {
  const host = await seedHost();
  // The add, on its own connection, holds the payout lock and saves its row while the erasure waits.
  const add = new Client({ connectionString: process.env.DATABASE_URL });
  await add.connect();
  let erasure: Promise<unknown> | undefined;
  try {
    await add.query("BEGIN");
    await add.query(
      'SELECT 1 FROM "ExpertProfile" WHERE "id" = $1 FOR UPDATE',
      [host.expertProfileId],
    );
    erasure = scrubUser(prisma, host.userId, { selfService: true });
    const deadline = Date.now() + 5_000;
    let waiting = false;
    while (!waiting && Date.now() < deadline) {
      const { rows } = await add.query<{ waiting: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks
          WHERE NOT granted AND pid <> pg_backend_pid()
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        ) AS waiting`);
      waiting = rows[0]?.waiting === true;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    await add.query(
      `INSERT INTO "PayoutAccount" ("id", "expertProfileId", "provider", "accountType",
         "accountHolderName", "accountNumberLast4", "ifscCode", "razorpayFundAccId", "updatedAt")
       VALUES (uuidv7(), $1, 'RAZORPAY', 'BANK_ACCOUNT', 'Asha Rao', '4321', 'HDFC0000001', $2, now())`,
      [host.expertProfileId, `fa_${randomUUID()}`],
    );
    await add.query("COMMIT");
    await erasure;
  } finally {
    await add.query("ROLLBACK").catch(() => undefined);
    await erasure?.catch(() => undefined);
    await add.end();
  }

  expect(
    await prisma.payoutAccount.findMany({
      where: { expertProfileId: host.expertProfileId },
      select: {
        accountHolderName: true,
        accountNumberLast4: true,
        ifscCode: true,
      },
    }),
  ).toEqual([
    { accountHolderName: null, accountNumberLast4: null, ifscCode: null },
  ]);
});

/** A completed ₹1 from the expert's own account, as RazorpayX reports it. */
function completedReversePennyDrop(expertProfileId: string): string {
  const validationId = `fav_${randomUUID().slice(0, 12)}`;
  mockRazorpayX.validations.set(validationId, {
    id: validationId,
    status: "completed",
    referenceId: expertProfileId,
    accountStatus: "valid",
    registeredName: "ASHA RAO",
    bankAccount: {
      accountNumber: "555566667777",
      ifsc: "HDFC0000001",
      bankName: "HDFC Bank",
    },
  });
  return validationId;
}

it("a ₹1 that settles after the erasure creates nothing at RazorpayX", async () => {
  const host = await seedHost();
  const validationId = completedReversePennyDrop(host.expertProfileId);
  await scrubUser(prisma, host.userId, { selfService: true });
  const createdBefore = mockRazorpayX.created;

  await expect(
    settleReversePennyDrop(host.expertProfileId, validationId),
  ).rejects.toMatchObject({ code: "EXPERT_ERASED" });

  expect(mockRazorpayX.created).toBe(createdBefore);
});

it("a ₹1 webhook that arrives after the erasure creates nothing at RazorpayX and is answered", async () => {
  const host = await seedHost();
  await scrubUser(prisma, host.userId, { selfService: true });
  const createdBefore = mockRazorpayX.created;

  await expect(
    handleFundAccountValidationWebhook("fund_account.validation.completed", {
      id: `fav_${randomUUID().slice(0, 12)}`,
      status: "completed",
      reference_id: host.expertProfileId,
      validation_results: {
        account_status: "active",
        registered_name: "ASHA RAO",
        bank_account: {
          account_number: "555566667777",
          ifsc: "HDFC0000001",
          bank_name: "HDFC Bank",
        },
      },
    }),
  ).resolves.toBeUndefined();

  expect(mockRazorpayX.created).toBe(createdBefore);
  expect(
    await prisma.payoutAccount.count({
      where: { expertProfileId: host.expertProfileId },
    }),
  ).toBe(0);
});

it("a ₹1 whose RazorpayX objects are made while the erasure commits leaves none of them active", async () => {
  const host = await seedHost();
  const validationId = completedReversePennyDrop(host.expertProfileId);
  const activeBefore = new Set(mockRazorpayX.active);
  mockRazorpayX.beforeCreate = async () => {
    await scrubUser(prisma, host.userId, { selfService: true });
  };

  await expect(
    settleReversePennyDrop(host.expertProfileId, validationId),
  ).rejects.toMatchObject({ code: "EXPERT_ERASED" });

  expect(
    [...mockRazorpayX.active].filter((id) => !activeBefore.has(id)),
  ).toEqual([]);
  expect(
    await prisma.payoutAccount.count({
      where: { expertProfileId: host.expertProfileId },
    }),
  ).toBe(0);
});

it("RazorpayX objects it cannot deactivate at once are queued on the erasure request for the retry sweep", async () => {
  const host = await seedHost();
  const request = await prisma.erasureRequest.create({
    data: { userId: host.userId, status: "IN_PROGRESS" },
  });
  const validationId = completedReversePennyDrop(host.expertProfileId);
  const activeBefore = new Set(mockRazorpayX.active);
  mockRazorpayX.beforeCreate = async () => {
    await scrubUser(prisma, host.userId, { selfService: true });
  };
  mockRazorpayX.refuseDeactivation = true;
  try {
    await expect(
      settleReversePennyDrop(host.expertProfileId, validationId),
    ).rejects.toMatchObject({ code: "EXPERT_ERASED" });
  } finally {
    mockRazorpayX.refuseDeactivation = false;
  }
  const left = [...mockRazorpayX.active].filter((id) => !activeBefore.has(id));
  expect(left).toHaveLength(2);

  const queued = await prisma.vendorErasureOutbox.findMany({
    where: { erasureRequestId: request.id, vendor: "RAZORPAY" },
    select: { status: true, payload: true },
  });
  expect(queued).toEqual([
    {
      status: "RETRY",
      payload: {
        customerId: null,
        payoutAccounts: [
          {
            razorpayContactId: expect.stringMatching(/^cont_/),
            razorpayFundAccId: expect.stringMatching(/^fa_/),
          },
        ],
      },
    },
  ]);

  // The retry sweep hands that payload to the erasure's own off-boarding, which retires both.
  const payload = queued[0].payload as {
    payoutAccounts: { razorpayContactId: string; razorpayFundAccId: string }[];
  };
  expect(
    await offboardPaymentVendors(prisma, {
      userId: host.userId,
      razorpayCustomerId: null,
      payoutAccounts: payload.payoutAccounts,
    }),
  ).toEqual([]);
  expect(
    [...mockRazorpayX.active].filter((id) => !activeBefore.has(id)),
  ).toEqual([]);
});

/** The expert types a bank account on the Get-paid page. */
function typeBankAccount(userId: string) {
  mockSession.user.id = userId;
  return addAccount(
    new NextRequest("http://localhost/api", {
      method: "POST",
      body: JSON.stringify({
        accountType: "BANK_ACCOUNT",
        accountHolderName: "Asha Rao",
        accountNumber: `${Date.now()}`.slice(-12),
        ifscCode: "HDFC0000001",
      }),
    }),
  );
}

it("a bank account typed after the erasure creates nothing at RazorpayX", async () => {
  const host = await seedHost();
  await scrubUser(prisma, host.userId, { selfService: true });
  const createdBefore = mockRazorpayX.created;

  expect((await typeBankAccount(host.userId)).status).toBe(410);

  expect(mockRazorpayX.created).toBe(createdBefore);
});

it("a bank account typed while the erasure commits leaves none of its RazorpayX objects active", async () => {
  const host = await seedHost();
  const activeBefore = new Set(mockRazorpayX.active);
  mockRazorpayX.beforeCreate = async () => {
    await scrubUser(prisma, host.userId, { selfService: true });
  };

  expect((await typeBankAccount(host.userId)).status).toBe(410);

  expect(
    [...mockRazorpayX.active].filter((id) => !activeBefore.has(id)),
  ).toEqual([]);
});
