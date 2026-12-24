/**
 * A payout account pays only once the bank's holder name matches the expert's confirmed PAN
 * name, on real Postgres through the real routes with RazorpayX faked: a match is paid; a close
 * name waits for an administrator and a stranger's name is refused, neither paid; an account
 * added before the PAN is confirmed waits and is scored when it is; the ₹1 reverse penny drop
 * no longer verifies a stranger's account; reverify asks about a UPI id as a UPI id, reopens an
 * automatic name check so a late answer is scored, and never touches an administrator's decision;
 * an approval below the review line needs the expert's own document; and the database refuses a
 * verified row in any other state.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireBackofficeSurface: async () => ({ session: mockSession }),
}));
vi.mock("../../lib/redis", async () => ({
  ...(await vi.importActual<typeof import("../../lib/redis")>(
    "../../lib/redis",
  )),
  acquireLock: async () => "token",
  releaseLock: async () => undefined,
  isMockRedis: () => false,
  checkRedisHealth: async () => true,
}));
vi.mock("../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./booking/harness-edges.vt")>(
      "./booking/harness-edges.vt",
    )
  ).markupEmailMock(),
);
vi.mock("../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../lib/feature-flags")>(
    "../../lib/feature-flags",
  )),
  ENABLE_LIVE_PAYOUTS: true,
}));
vi.mock("../../lib/payments/payouts/balance-preflight", () => ({
  __esModule: true,
  assertPayoutBalance: async () => ({ ok: true }),
}));

/** The name RazorpayX reports the bank holds for the next account validated, how it was last asked, and whether it answers later. */
const mockBank = vi.hoisted(() => ({
  registeredName: "",
  askedAs: undefined as string | undefined,
  answersLater: false,
  /** The id of the validation the last request started. */
  lastValidationId: "",
  validations: 0,
  /** Runs while the bank holds the next request, before it answers. */
  duringCall: undefined as (() => Promise<void>) | undefined,
  /** The next validation request fails, after `duringCall` has run. */
  failNext: false,
  /** Reading a validation back fails, as an unreachable RazorpayX would. */
  readFails: false,
}));
const mockValidations = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../../lib/payments/payouts/razorpay-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/razorpay-payouts")
  >("../../lib/payments/payouts/razorpay-payouts")),
  isRazorpayPayoutsConfigured: () => true,
  getRazorpayPayoutsService: () => ({
    createContact: async () => ({ id: `cont_${randomUUID()}` }),
    createFundAccount: async () => ({ id: `fa_${randomUUID()}` }),
    validateBankAccount: async (
      _fundAccountId: string,
      options?: { accountType?: string },
    ) => {
      mockBank.askedAs = options?.accountType;
      mockBank.validations += 1;
      const id = `fav_test_${mockBank.validations}`;
      mockBank.lastValidationId = id;
      const during = mockBank.duringCall;
      mockBank.duringCall = undefined;
      if (during) await during();
      if (mockBank.failNext) {
        mockBank.failNext = false;
        throw new Error("RazorpayX is unreachable");
      }
      return mockBank.answersLater
        ? {
            id,
            status: "created",
            accountStatus: "unknown",
            registeredName: null,
          }
        : {
            id,
            status: "completed",
            accountStatus: "valid",
            registeredName: mockBank.registeredName,
          };
    },
    fetchFundAccountValidation: async (id: string) => {
      if (mockBank.readFails) throw new Error("RazorpayX is unreachable");
      return (
        mockValidations.get(id) ?? {
          id,
          status: "created",
          accountStatus: "unknown",
          registeredName: null,
        }
      );
    },
  }),
}));

import {
  GET as listAccounts,
  POST as addAccount,
} from "../../app/api/consultant/payout-accounts/route";
import { readConsultantPayoutSetup } from "../../lib/data/consultant-payout-setup";
import { Client } from "pg";
import { assertDisposableDatabase } from "./guard";
import { newValidationReservation } from "../../lib/payments/payouts/validation-reservation";
import { PATCH as changeAccount } from "../../app/api/consultant/payout-accounts/[id]/route";
import { POST as verifyPan } from "../../app/api/admin/users/[userId]/tax-info/verify-pan/route";
import { PUT as saveTaxInfo } from "../../app/api/consultant/tax-info/route";
import { POST as evidenceCase } from "../../app/api/consultant/payout-accounts/[id]/evidence-case/route";
import { readUser360Section } from "../../lib/backoffice/user-360";
import {
  GET as listNameChecks,
  POST as decideName,
} from "../../app/api/admin/payout-accounts/name-checks/route";
import {
  handleFundAccountValidationWebhook,
  settleReversePennyDrop,
} from "../../lib/payments/payouts/reverse-penny-drop";
import { createPayoutBatch } from "../../lib/payments/payouts/payout-service";

const PAN_NAME = "Rajesh Kumar";
let expert = { userId: "", expertProfileId: "" };
let adminId = "";

const post = (body: unknown) =>
  new NextRequest("http://localhost/api", {
    method: "POST",
    body: JSON.stringify(body),
  });

/** Acts as the expert, or as an administrator, for the next request. */
function actAs(who: "expert" | "admin") {
  mockSession.user.id = who === "expert" ? expert.userId : adminId;
  mockSession.user.role = who === "expert" ? "USER" : "ADMIN";
}

async function addBankAccount(registeredName: string) {
  actAs("expert");
  mockBank.registeredName = registeredName;
  const res = await addAccount(
    post({
      accountType: "BANK_ACCOUNT",
      accountHolderName: PAN_NAME,
      accountNumber: `${Date.now()}`.slice(-12),
      ifscCode: "HDFC0000001",
    }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { account: { id: string } }).account.id;
}

/** The expert's PAN on file, with the name they stated beside it. */
function statePan(panHolderName = PAN_NAME) {
  return prisma.expertTaxInfo.create({
    data: {
      expertProfileId: expert.expertProfileId,
      panEncrypted: new Uint8Array([1, 2, 3]),
      panLast4: "234F",
      panHolderName,
    },
  });
}

/** The PAN panel as the administrator's User 360 page loads it, on the Expert tab. */
async function panPanel() {
  const view = await readUser360Section(expert.userId, "expert");
  if (!view?.pan) throw new Error("the page shows no PAN");
  return view.pan;
}

/** An administrator verifies the PAN through the door, sending back what the page showed. */
function verifyReviewed(
  reviewedPanHolderName: string,
  shown: { reviewVersion: string | null },
) {
  actAs("admin");
  return verifyPan(
    post({
      decision: "VERIFY",
      reason: "Checked on the IT portal",
      reviewedPanLast4: "234F",
      reviewedPanHolderName,
      reviewedPanVersion: shown.reviewVersion,
    }),
    { params: Promise.resolve({ userId: expert.userId }) },
  );
}

/** The expert states the PAN name, and an administrator verifies what the page showed. */
async function confirmPan(panHolderName = PAN_NAME) {
  await statePan(panHolderName);
  expect((await verifyReviewed(panHolderName, await panPanel())).status).toBe(
    200,
  );
}

/** A typed account whose bank name matches the PAN: scored 100, waiting for a person. */
const TYPED_MATCH = {
  nameCheck: "NEEDS_REVIEW",
  isVerified: false,
  nameMatchScore: 100,
};

/** An account added by the ₹1 the expert sends from it (the reverse penny drop), held under `registeredName`. */
async function addProvenAccount(registeredName: string): Promise<string> {
  const validationId = `fav_${randomUUID().slice(0, 12)}`;
  mockValidations.set(validationId, {
    id: validationId,
    status: "completed",
    referenceId: expert.expertProfileId,
    accountStatus: "valid",
    registeredName,
    bankAccount: {
      accountNumber: `${Date.now()}`.slice(-12),
      ifsc: "HDFC0000001",
      bankName: "HDFC Bank",
    },
  });
  const outcome = await settleReversePennyDrop(
    expert.expertProfileId,
    validationId,
  );
  if (outcome.status !== "verified") throw new Error("the ₹1 did not settle");
  return outcome.account.id;
}

const accountRow = (id: string) =>
  prisma.payoutAccount.findUniqueOrThrow({
    where: { id },
    select: { nameCheck: true, isVerified: true, nameMatchScore: true },
  });

/** Whether the payout batch mints a payout for one READY earning. */
async function paid(): Promise<boolean> {
  const buyer = await seedUser();
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(80_000),
      originalAmountPaise: BigInt(80_000),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(80_000) }] },
      expiresAt: null,
    },
  });
  await prisma.expertEarnings.create({
    data: {
      expertProfileId: expert.expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(80_000),
      platformFeePaise: BigInt(16_000),
      expertSharePaise: BigInt(64_000),
      status: "READY",
      holdUntilAt: new Date(Date.now() - 60_000),
    },
  });
  const run = await createPayoutBatch([expert.expertProfileId]);
  return run.minted === 1;
}

/** The administrator's queue as it lists one account, with the stamp of its evidence, on whichever page. */
async function listed(id: string) {
  actAs("admin");
  for (let page = 1; ; page++) {
    const res = await listNameChecks(
      new NextRequest(
        `http://localhost/api/admin/payout-accounts/name-checks?page=${page}`,
      ),
    );
    const { accounts } = (await res.json()) as {
      accounts: { id: string; evidenceVersion: string }[];
    };
    const row = accounts.find((account) => account.id === id);
    if (row) return row;
    if (accounts.length === 0)
      throw new Error("the queue does not list the account");
  }
}

/** A decision on an account as the queue listed it now, unless the body names what was reviewed. */
async function decide(body: Record<string, unknown>) {
  const reviewedEvidenceVersion =
    body.reviewedEvidenceVersion ??
    (await listed(String(body.payoutAccountId))).evidenceVersion;
  actAs("admin");
  return decideName(
    post({
      reason: "Cheque checked by phone",
      reviewedEvidenceVersion,
      ...body,
    }),
    { params: Promise.resolve({}) },
  );
}

/** RazorpayX's `fund_account.validation.completed` for `validationId` on the account's fund account. */
async function webhookAnswers(
  accountId: string,
  validationId: string,
  registeredName: string,
) {
  const { razorpayFundAccId } = await prisma.payoutAccount.findUniqueOrThrow({
    where: { id: accountId },
    select: { razorpayFundAccId: true },
  });
  await handleFundAccountValidationWebhook(
    "fund_account.validation.completed",
    {
      id: validationId,
      status: "completed",
      reference_id: expert.expertProfileId,
      fund_account: {
        id: razorpayFundAccId ?? "",
        account_type: "bank_account",
      },
      validation_results: {
        account_status: "active",
        registered_name: registeredName,
      },
    },
  );
}

/** The expert presses "Send a cancelled cheque" on the account, as `who`. */
function openEvidenceCase(
  accountId: string,
  who: "expert" | "other" = "expert",
) {
  if (who === "expert") actAs("expert");
  return evidenceCase(post({}), { params: Promise.resolve({ id: accountId }) });
}

/** The case the account is linked to. */
async function linkedCaseId(accountId: string): Promise<string> {
  const { nameEvidenceCaseId } = await prisma.payoutAccount.findUniqueOrThrow({
    where: { id: accountId },
    select: { nameEvidenceCaseId: true },
  });
  if (!nameEvidenceCaseId) throw new Error("the account is linked to no case");
  return nameEvidenceCaseId;
}

/** A completed upload by the expert to the case. */
async function uploadTo(
  caseId: string,
  uploadedById: string = expert.userId,
): Promise<string> {
  const file = await prisma.supportCaseAttachment.create({
    data: {
      caseId,
      uploadedById,
      originalName: "cancelled-cheque.pdf",
      mimeType: "application/pdf",
      fileSize: 1024,
      storagePath: `support-cases/${caseId}/${randomUUID()}`,
      completedAt: new Date(),
    },
  });
  return file.id;
}

/** The expert asks the bank to check the account again. */
function reverify(id: string) {
  actAs("expert");
  return changeAccount(
    new NextRequest("http://localhost/api", {
      method: "PATCH",
      body: JSON.stringify({ action: "reverify" }),
    }),
    { params: Promise.resolve({ id }) },
  );
}

beforeEach(async () => {
  mockBank.answersLater = false;
  mockBank.failNext = false;
  mockBank.readFails = false;
  expert = await seedHost();
  adminId = (await seedUser("ADMIN")).userId;
});

it.each([
  ["RAJESH KUMAR", "NEEDS_REVIEW", false],
  ["RAAJESH KUMAR", "NEEDS_REVIEW", false],
  ["R KUMAR", "NEEDS_REVIEW", false],
  ["SUNITA DEVI", "REFUSED", false],
])(
  "a typed account the bank holds under %s is %s and not paid: a name match alone proves no control",
  async (registeredName, nameCheck, payable) => {
    await confirmPan();
    const id = await addBankAccount(registeredName);
    expect(await accountRow(id)).toMatchObject({
      nameCheck,
      isVerified: payable,
    });
    expect(await paid()).toBe(payable);
  },
);

it("an account proven with ₹1 from it and a matching name is verified and paid", async () => {
  await confirmPan();
  const id = await addProvenAccount("RAJESH KUMAR");
  expect(await accountRow(id)).toEqual({
    nameCheck: "MATCHED",
    isVerified: true,
    nameMatchScore: 100,
  });
  expect(await paid()).toBe(true);
});

it("an account added before the PAN is confirmed waits, and is scored when it is", async () => {
  const id = await addProvenAccount("RAJESH KUMAR");
  expect(await accountRow(id)).toEqual({
    nameCheck: "AWAITING_PAN_NAME",
    isVerified: false,
    nameMatchScore: null,
  });
  expect(await paid()).toBe(false);

  await confirmPan();
  expect(await accountRow(id)).toEqual({
    nameCheck: "MATCHED",
    isVerified: true,
    nameMatchScore: 100,
  });
  expect(await paid()).toBe(true);
});

it("the ₹1 reverse penny drop does not verify a stranger's account", async () => {
  await confirmPan();
  const validationId = `fav_${randomUUID().slice(0, 12)}`;
  mockValidations.set(validationId, {
    id: validationId,
    status: "completed",
    referenceId: expert.expertProfileId,
    accountStatus: "valid",
    registeredName: "SUNITA DEVI",
    bankAccount: {
      accountNumber: "555566667777",
      ifsc: "HDFC0000001",
      bankName: "HDFC Bank",
    },
  });

  const outcome = await settleReversePennyDrop(
    expert.expertProfileId,
    validationId,
  );

  expect(outcome).toMatchObject({
    status: "verified",
    account: { isVerified: false, nameCheck: "REFUSED" },
  });
  expect(await paid()).toBe(false);
});

it("an approval below the review line needs the expert's own document, and then the account is paid", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");

  actAs("admin");
  const queue = await listNameChecks(
    new NextRequest("http://localhost/api/admin/payout-accounts/name-checks"),
  );
  expect(await queue.json()).toMatchObject({
    accounts: expect.arrayContaining([
      expect.objectContaining({
        id,
        nameCheck: "REFUSED",
        panHolderName: PAN_NAME,
        bankRegisteredName: "SUNITA DEVI",
      }),
    ]),
  });

  const bare = await decide({ payoutAccountId: id, decision: "APPROVE" });
  expect(bare.status).toBe(422);
  expect((await bare.json()).code).toBe("DOCUMENT_REQUIRED");
  expect(await accountRow(id)).toMatchObject({ nameCheck: "REFUSED" });

  // The same expert's cheque, uploaded to another case of theirs, is refused.
  const otherCase = await prisma.supportCase.create({
    data: {
      referenceNumber: randomUUID().slice(0, 18),
      title: "Joint account",
      category: "GENERAL_INQUIRY",
      description: "My wife's account",
      requesterUserId: expert.userId,
      submitterUserId: expert.userId,
    },
  });
  const strayCheque = await uploadTo(otherCase.id);
  const stray = await decide({
    payoutAccountId: id,
    decision: "APPROVE",
    documentId: strayCheque,
    documentType: "CANCELLED_CHEQUE",
  });
  expect(stray.status).toBe(422);
  expect((await stray.json()).code).toBe("DOCUMENT_NOT_FROM_ACCOUNT_CASE");

  const reviewed = await listed(id);
  const linkedCase = await openEvidenceCase(id);
  expect(linkedCase.status).toBe(200);
  const cheque = { id: await uploadTo(await linkedCaseId(id)) };

  const untyped = await decide({
    payoutAccountId: id,
    decision: "APPROVE",
    documentId: cheque.id,
  });
  expect(untyped.status).toBe(422);
  expect((await untyped.json()).code).toBe("DOCUMENT_TYPE_REQUIRED");

  const approved = await decide({
    payoutAccountId: id,
    decision: "APPROVE",
    documentId: cheque.id,
    documentType: "CANCELLED_CHEQUE",
  });
  expect(approved.status).toBe(200);
  expect(
    await prisma.opsActionLog.findFirstOrThrow({
      where: { targetId: id, action: "payoutAccount.name.approve" },
      select: { after: true },
    }),
  ).toMatchObject({
    after: { documentType: "CANCELLED_CHEQUE", nameDocumentId: cheque.id },
  });
  expect(
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id },
      select: {
        nameCheck: true,
        isVerified: true,
        nameDecidedById: true,
        nameDecisionReason: true,
        nameDocumentId: true,
      },
    }),
  ).toEqual({
    nameCheck: "APPROVED",
    isVerified: true,
    nameDecidedById: adminId,
    nameDecisionReason: "Cheque checked by phone",
    nameDocumentId: cheque.id,
  });
  expect(await paid()).toBe(true);

  // A decided account leaves the queue, so this is a decision sent from the stale page.
  const again = await decide({
    payoutAccountId: id,
    decision: "REFUSE",
    reviewedEvidenceVersion: reviewed.evidenceVersion,
  });
  expect((await again.json()).code).toBe("NOT_AWAITING_DECISION");
});

it.each(["NEEDS_REVIEW", null] as const)(
  "the database refuses a verified account whose name check is %s",
  async (nameCheck) => {
    const id = await addBankAccount("R KUMAR");
    await expect(
      prisma.payoutAccount.update({
        where: { id },
        data: { isVerified: true, nameCheck },
      }),
    ).rejects.toThrow(/payout_account_verified_name_passed/);
  },
);

it("the database refuses an approval that names no administrator, and takes an unchecked account", async () => {
  const id = await addBankAccount("R KUMAR");
  await expect(
    prisma.payoutAccount.update({
      where: { id },
      data: { isVerified: true, nameCheck: "APPROVED" },
    }),
  ).rejects.toThrow(/payout_account_name_approval_recorded/);
  await prisma.payoutAccount.update({
    where: { id },
    data: { nameCheck: null, nameDecidedById: null, nameDecisionReason: null },
  });
  expect(await accountRow(id)).toMatchObject({ nameCheck: null });
});

it("reverify checks a UPI id as a UPI id, and scores the bank's answer", async () => {
  await confirmPan();
  actAs("expert");
  mockBank.registeredName = "SUNITA DEVI";
  const added = await addAccount(
    post({
      accountType: "UPI",
      accountHolderName: PAN_NAME,
      upiId: "rajesh@okbank",
    }),
  );
  const { account } = (await added.json()) as { account: { id: string } };
  expect(await accountRow(account.id)).toMatchObject({ nameCheck: "REFUSED" });

  mockBank.askedAs = undefined;
  mockBank.registeredName = "RAJESH KUMAR";
  const res = await reverify(account.id);

  expect(res.status).toBe(200);
  expect(mockBank.askedAs).toBe("vpa");
  expect(await accountRow(account.id)).toEqual(TYPED_MATCH);
});

it("a reverify the bank answers later is scored when its answer arrives, though the account was refused", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");
  expect(await accountRow(id)).toMatchObject({ nameCheck: "REFUSED" });

  mockBank.answersLater = true;
  expect((await reverify(id)).status).toBe(200);
  await webhookAnswers(id, mockBank.lastValidationId, "RAJESH KUMAR");

  expect(await accountRow(id)).toEqual(TYPED_MATCH);
});

it("a reverify of an account an administrator decided is refused, and the decision stands", async () => {
  await confirmPan();
  const id = await addProvenAccount("R KUMAR");
  expect(
    (await decide({ payoutAccountId: id, decision: "APPROVE" })).status,
  ).toBe(200);

  mockBank.registeredName = "SUNITA DEVI";
  const res = await reverify(id);

  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("NAME_CHECK_DECIDED");
  expect(await accountRow(id)).toMatchObject({
    nameCheck: "APPROVED",
    isVerified: true,
  });
});

it("a name the expert changed after the administrator's page loaded is not verified", async () => {
  await statePan();
  const id = await addBankAccount("RAJESH KUMAR");
  const shown = await panPanel();

  actAs("expert");
  const changed = await saveTaxInfo(
    new NextRequest("http://localhost/api", {
      method: "PUT",
      body: JSON.stringify({ panHolderName: "Sunita Devi" }),
    }),
  );
  expect(changed.status).toBe(200);
  const res = await verifyReviewed(PAN_NAME, shown);

  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("PAN_CHANGED");
  expect(
    await prisma.expertTaxInfo.findUniqueOrThrow({
      where: { expertProfileId: expert.expertProfileId },
      select: { isPanVerified: true },
    }),
  ).toEqual({ isPanVerified: false });
  expect(await accountRow(id)).toMatchObject({
    nameCheck: "AWAITING_PAN_NAME",
    isVerified: false,
  });
});

it("the name the administrator reviewed is verified, and the waiting account is scored against it", async () => {
  await statePan();
  const id = await addBankAccount("R KUMAR");

  const res = await verifyReviewed(PAN_NAME, await panPanel());

  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ panHolderName: PAN_NAME });
  expect(await accountRow(id)).toEqual({
    nameCheck: "NEEDS_REVIEW",
    isVerified: false,
    nameMatchScore: 75,
  });
});

it.each([
  ["RAJESH DEV KUMAR SHARMA / ASHA", "REFUSED"],
  ["RAJESH DEV KUMAR SHARMA TEXTILES", "NEEDS_REVIEW"],
] as const)(
  "an account the bank holds jointly or with a word the PAN lacks, %s, is %s and not paid",
  async (registeredName, nameCheck) => {
    await confirmPan("Rajesh Dev Kumar Sharma");
    const id = await addBankAccount(registeredName);
    expect(await accountRow(id)).toMatchObject({
      nameCheck,
      isVerified: false,
    });
    expect(await paid()).toBe(false);
  },
);

it("a different PAN with the same last four and the same name, stored after the page loaded, is not verified", async () => {
  await statePan();
  const shown = await panPanel();
  // The expert replaces the PAN: another number, the same ending, the same stated name.
  await prisma.expertTaxInfo.update({
    where: { expertProfileId: expert.expertProfileId },
    data: { panEncrypted: new Uint8Array([9, 8, 7]), panLast4: "234F" },
  });

  const res = await verifyReviewed(PAN_NAME, shown);

  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("PAN_CHANGED");
  expect(
    await prisma.expertTaxInfo.findUniqueOrThrow({
      where: { expertProfileId: expert.expertProfileId },
      select: { isPanVerified: true },
    }),
  ).toEqual({ isPanVerified: false });
});

it("an approval of evidence that changed within the review band after the queue loaded is refused", async () => {
  await confirmPan();
  const id = await addBankAccount("R KUMAR");
  const { evidenceVersion } = await listed(id);

  // The bank now holds the account under another name that scores the same.
  mockBank.registeredName = "RAJ KUMAR";
  expect((await reverify(id)).status).toBe(200);
  expect(await accountRow(id)).toEqual({
    nameCheck: "NEEDS_REVIEW",
    isVerified: false,
    nameMatchScore: 75,
  });

  const res = await decide({
    payoutAccountId: id,
    decision: "APPROVE",
    reviewedEvidenceVersion: evidenceVersion,
  });

  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("NAME_CHECK_CHANGED");
  expect(await accountRow(id)).toMatchObject({
    nameCheck: "NEEDS_REVIEW",
    isVerified: false,
  });
});

it("an older validation's late answer writes nothing once a newer reverify has started, and the newer answer stands", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");
  mockBank.answersLater = true;
  expect((await reverify(id)).status).toBe(200);
  const older = mockBank.lastValidationId;

  // The newer reverify's bank call is held while the older validation's webhook lands.
  mockBank.answersLater = false;
  mockBank.registeredName = "SUNITA DEVI";
  mockBank.duringCall = () => webhookAnswers(id, older, "RAJESH KUMAR");
  expect((await reverify(id)).status).toBe(200);

  expect(await accountRow(id)).toEqual({
    nameCheck: "REFUSED",
    isVerified: false,
    nameMatchScore: 0,
  });
  expect(await paid()).toBe(false);
});

it("an answer to a validation the account no longer waits on writes nothing", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");
  mockBank.answersLater = true;
  expect((await reverify(id)).status).toBe(200);
  const older = mockBank.lastValidationId;
  expect((await reverify(id)).status).toBe(200);

  await webhookAnswers(id, older, "RAJESH KUMAR");
  expect(await accountRow(id)).toMatchObject({ nameCheck: null });
  await webhookAnswers(id, mockBank.lastValidationId, "RAJESH KUMAR");
  expect(await accountRow(id)).toEqual(TYPED_MATCH);
});

/** The bank completes the validation it is holding and its webhook lands, before the request that started it returns. */
function bankAnswersDuringTheCall(
  accountId: () => Promise<string>,
  registeredName: string,
) {
  mockBank.duringCall = async () => {
    const validationId = mockBank.lastValidationId;
    mockValidations.set(validationId, {
      id: validationId,
      status: "completed",
      referenceId: null,
      accountStatus: "valid",
      registeredName,
      nameMatchScore: null,
      failureReason: null,
      bankAccount: null,
      upiIntent: null,
    });
    const id = await accountId().catch(() => null);
    if (id) await webhookAnswers(id, validationId, registeredName);
  };
}

it("a reverify's own answer that lands before its wait is recorded is applied, not dropped", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");
  mockBank.answersLater = true;
  bankAnswersDuringTheCall(async () => id, "RAJESH KUMAR");

  expect((await reverify(id)).status).toBe(200);

  expect(await accountRow(id)).toEqual(TYPED_MATCH);
});

it("an add whose validation completes before the account is saved takes that answer", async () => {
  await confirmPan();
  mockBank.answersLater = true;
  // The account does not exist yet while the bank holds the call, so its webhook finds nothing.
  bankAnswersDuringTheCall(async () => {
    throw new Error("not saved yet");
  }, "RAJESH KUMAR");

  const id = await addBankAccount("");

  expect(await accountRow(id)).toEqual(TYPED_MATCH);
});

it("the cheque button opens one case for the account, and a second press while it is open returns it", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");

  const first = await openEvidenceCase(id);
  const second = await openEvidenceCase(id);

  const [a, b] = [await first.json(), await second.json()];
  expect(a.caseKey).toBe(`c_${await linkedCaseId(id)}`);
  expect(b).toEqual({ caseKey: a.caseKey, reused: true });
});

it("another expert cannot open a case for, or link, an account that is not theirs", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");
  const stranger = await seedHost();
  mockSession.user.id = stranger.userId;
  mockSession.user.role = "USER";

  const res = await openEvidenceCase(id, "other");

  expect(res.status).toBe(404);
  expect(
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id },
      select: { nameEvidenceCaseId: true },
    }),
  ).toEqual({ nameEvidenceCaseId: null });
});

it("no response or read the expert gets carries the name the bank holds a stranger's account under", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");
  actAs("expert");
  const added = await addAccount(
    post({
      accountType: "BANK_ACCOUNT",
      accountHolderName: PAN_NAME,
      accountNumber: `${Date.now()}`.slice(-12),
      ifscCode: "HDFC0000001",
    }),
  );
  const reverified = await reverify(id);
  actAs("expert");
  const listed = await listAccounts();
  const setup = await readConsultantPayoutSetup(expert.expertProfileId);
  const validationId = `fav_${randomUUID().slice(0, 12)}`;
  mockValidations.set(validationId, {
    id: validationId,
    status: "completed",
    referenceId: expert.expertProfileId,
    accountStatus: "valid",
    registeredName: "SUNITA DEVI",
    bankAccount: {
      accountNumber: "555566667777",
      ifsc: "HDFC0000001",
      bankName: "HDFC Bank",
    },
  });
  const proven = await settleReversePennyDrop(
    expert.expertProfileId,
    validationId,
  );

  const bodies = [
    await added.text(),
    await reverified.text(),
    await listed.text(),
    JSON.stringify(setup),
    JSON.stringify(proven),
  ];
  for (const body of bodies) {
    expect(body).not.toMatch(/SUNITA/i);
    expect(body).not.toMatch(
      /nameMatchScore|bankRegisteredName|registeredName/,
    );
  }
  // The administrator's review path keeps the bank's name.
  expect(
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id },
      select: { bankRegisteredName: true },
    }),
  ).toEqual({ bankRegisteredName: "SUNITA DEVI" });
});

/** The wait the account holds now. */
const waitOf = async (id: string) =>
  (
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id },
      select: { pendingValidationId: true },
    })
  ).pendingValidationId;

describe("a reverify swaps the account's wait, never clears it", () => {
  beforeAll(() => assertDisposableDatabase());

  it("an older reverify does not clear a wait a newer one installed after it read the account", async () => {
    await confirmPan();
    const id = await addBankAccount("SUNITA DEVI");
    mockBank.answersLater = true;
    expect((await reverify(id)).status).toBe(200);
    expect(await accountRow(id)).toMatchObject({ nameCheck: null });

    // The older request reads the account, then waits for the row a newer request holds.
    const newer = new Client({ connectionString: process.env.DATABASE_URL });
    await newer.connect();
    let older: Promise<Response> | undefined;
    try {
      await newer.query("BEGIN");
      await newer.query(
        'SELECT 1 FROM "PayoutAccount" WHERE "id" = $1 FOR UPDATE',
        [id],
      );
      older = reverify(id);
      const deadline = Date.now() + 5_000;
      let waiting = false;
      while (!waiting && Date.now() < deadline) {
        const { rows } = await newer.query<{ waiting: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE NOT granted AND pid <> pg_backend_pid()
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          ) AS waiting`);
        waiting = rows[0]?.waiting === true;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      await newer.query(
        'UPDATE "PayoutAccount" SET "pendingValidationId" = $2 WHERE "id" = $1',
        [id, "fav_newer_v2"],
      );
      await newer.query("COMMIT");
      expect((await older).status).toBe(409);
    } finally {
      await newer.query("ROLLBACK").catch(() => undefined);
      await older?.catch(() => undefined);
      await newer.end();
    }

    expect(await waitOf(id)).toBe("fav_newer_v2");
  });

  it("a bank error leaves the earlier wait as it was", async () => {
    await confirmPan();
    const id = await addBankAccount("SUNITA DEVI");
    mockBank.answersLater = true;
    expect((await reverify(id)).status).toBe(200);
    const earlier = mockBank.lastValidationId;

    mockBank.failNext = true;
    expect((await reverify(id)).status).toBe(502);

    expect(await waitOf(id)).toBe(earlier);
    await webhookAnswers(id, earlier, "RAJESH KUMAR");
    expect(await accountRow(id)).toEqual(TYPED_MATCH);
  });

  it("an earlier wait's answer that lands during a failed reverify is still written", async () => {
    await confirmPan();
    const id = await addBankAccount("SUNITA DEVI");
    mockBank.answersLater = true;
    expect((await reverify(id)).status).toBe(200);
    const earlier = mockBank.lastValidationId;
    mockValidations.set(earlier, {
      id: earlier,
      status: "completed",
      referenceId: null,
      accountStatus: "valid",
      registeredName: "RAJESH KUMAR",
      nameMatchScore: null,
      failureReason: null,
      bankAccount: null,
      upiIntent: null,
    });

    mockBank.duringCall = () => webhookAnswers(id, earlier, "RAJESH KUMAR");
    mockBank.failNext = true;
    expect((await reverify(id)).status).toBe(502);

    expect(await accountRow(id)).toEqual(TYPED_MATCH);
    expect(await waitOf(id)).toBeNull();
  });
});

it("an answer missed while the read-back fails is recovered by Check again", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");
  mockBank.answersLater = true;
  mockBank.readFails = true;
  bankAnswersDuringTheCall(async () => id, "RAJESH KUMAR");
  expect((await reverify(id)).status).toBe(200);
  // The webhook landed before the wait and the read-back failed: the account still waits.
  expect(await accountRow(id)).toMatchObject({ nameCheck: null });

  mockBank.answersLater = false;
  mockBank.readFails = false;
  mockBank.registeredName = "RAJESH KUMAR";
  expect((await reverify(id)).status).toBe(200);
  expect(await accountRow(id)).toEqual(TYPED_MATCH);
});

it("a reverify that starts while another is asking the bank is refused, and the first one's answer is written", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");
  mockBank.answersLater = false;
  mockBank.registeredName = "RAJESH KUMAR";

  // A's bank call is held until B has answered or reached its own bank call, which is held until A answers; then B's fails.
  let finishA!: () => void;
  const aAnswered = new Promise<void>((resolve) => (finishA = resolve));
  let reachB!: () => void;
  const bAtTheBank = new Promise<void>((resolve) => (reachB = resolve));
  let second: Promise<Response> | undefined;
  mockBank.duringCall = async () => {
    mockBank.duringCall = async () => {
      reachB();
      await aAnswered;
      mockBank.failNext = true;
    };
    second = reverify(id);
    await Promise.race([bAtTheBank, second]);
  };
  try {
    const first = await reverify(id);
    finishA();
    const b = await second;

    expect(await waitOf(id)).toBeNull();
    expect(first.status).toBe(200);
    expect(b?.status).toBe(409);
    expect(await accountRow(id)).toEqual(TYPED_MATCH);
  } finally {
    finishA();
    mockBank.duringCall = undefined;
  }
});

it("a reservation left by a reverify that never finished is taken over, and a bank error then leaves no wait on it", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");
  const abandoned = newValidationReservation(
    new Date(Date.now() - 10 * 60_000),
  );
  await prisma.payoutAccount.update({
    where: { id },
    data: { pendingValidationId: abandoned },
  });

  mockBank.failNext = true;
  expect((await reverify(id)).status).toBe(502);
  expect(await waitOf(id)).toBeNull();

  mockBank.registeredName = "RAJESH KUMAR";
  expect((await reverify(id)).status).toBe(200);
  expect(await accountRow(id)).toEqual(TYPED_MATCH);
});

it.each([
  ["a typed account whose name is close", "R KUMAR"],
  ["a typed account whose name matches", "RAJESH KUMAR"],
  ["a typed account the bank gave no name for", ""],
])(
  "an approval of %s needs a document: only the ₹1 proves whose account it is",
  async (_case, registeredName) => {
    await confirmPan();
    const id = await addBankAccount(registeredName);
    expect(await accountRow(id)).toMatchObject({ nameCheck: "NEEDS_REVIEW" });

    const res = await decide({ payoutAccountId: id, decision: "APPROVE" });

    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("DOCUMENT_REQUIRED");
    expect(await accountRow(id)).toMatchObject({
      nameCheck: "NEEDS_REVIEW",
      isVerified: false,
    });
  },
);

it("an account the ₹1 proved, whose name is close, is approved without a document", async () => {
  await confirmPan();
  const id = await addProvenAccount("R KUMAR");
  expect(await accountRow(id)).toEqual({
    nameCheck: "NEEDS_REVIEW",
    isVerified: false,
    nameMatchScore: 75,
  });

  const res = await decide({ payoutAccountId: id, decision: "APPROVE" });

  expect(res.status).toBe(200);
  expect(await accountRow(id)).toMatchObject({
    nameCheck: "APPROVED",
    isVerified: true,
  });
});

it("the database refuses an approval with neither a document nor the ₹1's proof", async () => {
  await confirmPan();
  const id = await addBankAccount("R KUMAR");
  await expect(
    prisma.payoutAccount.update({
      where: { id },
      data: {
        nameCheck: "APPROVED",
        isVerified: true,
        nameDecidedById: adminId,
        nameDecidedAt: new Date(),
        nameDecisionReason: "Checked by phone",
      },
    }),
  ).rejects.toThrow(/payout_account_name_approval_supported/);
});

/** What the Get-paid page and the account list say about an account, as the expert reads them. */
async function expertReview(id: string) {
  const setup = await readConsultantPayoutSetup(expert.expertProfileId);
  actAs("expert");
  const listed = (await (await listAccounts()).json()) as {
    accounts: { id: string; nameReview: string | null }[];
  };
  const fromSetup = setup.accounts.find((a) => a.id === id)?.nameReview;
  const fromList = listed.accounts.find((a) => a.id === id)?.nameReview;
  expect(fromList).toEqual(fromSetup);
  return fromSetup;
}

it.each([
  ["R KUMAR", "PROOF_OR_DOCUMENT"],
  ["", "NO_BANK_NAME_PROOF_OR_DOCUMENT"],
  ["RAJESH KUMAR", "PROOF_OF_CONTROL"],
])(
  "a typed account the bank holds as %j asks the expert for %s",
  async (registeredName, nameReview) => {
    await confirmPan();
    const id = await addBankAccount(registeredName);
    expect(await expertReview(id)).toBe(nameReview);
  },
);

it("once the expert's cheque is on the account's case, the page stops asking for it", async () => {
  await confirmPan();
  const close = await addBankAccount("R KUMAR");
  const unnamed = await addBankAccount("");
  for (const id of [close, unnamed]) {
    expect((await openEvidenceCase(id)).status).toBe(200);
    await uploadTo(await linkedCaseId(id));
  }
  expect(await expertReview(close)).toBeNull();
  expect(await expertReview(unnamed)).toBe("NO_BANK_NAME");
});

it("once the ₹1 proves the account, the page stops asking for it: a close name waits for the team, and no name still needs a document", async () => {
  await confirmPan();
  const close = await addProvenAccount("R KUMAR");
  const unnamed = await addProvenAccount("");
  expect(await accountRow(close)).toMatchObject({
    nameCheck: "NEEDS_REVIEW",
    nameMatchScore: 75,
  });
  expect(await expertReview(close)).toBeNull();
  expect(await expertReview(unnamed)).toBe("NO_BANK_NAME_DOCUMENT");
});

it("a file a staff member put on the account's case does not stop the page asking for the expert's own", async () => {
  await confirmPan();
  const close = await addBankAccount("R KUMAR");
  const unnamed = await addBankAccount("");
  for (const id of [close, unnamed]) {
    expect((await openEvidenceCase(id)).status).toBe(200);
    await uploadTo(await linkedCaseId(id), adminId);
  }
  expect(await expertReview(close)).toBe("PROOF_OR_DOCUMENT");
  expect(await expertReview(unnamed)).toBe("NO_BANK_NAME_PROOF_OR_DOCUMENT");

  for (const id of [close, unnamed]) await uploadTo(await linkedCaseId(id));
  expect(await expertReview(close)).toBeNull();
  expect(await expertReview(unnamed)).toBe("NO_BANK_NAME");
});

it("an account the ₹1 proved, held in a business's name, still needs a document to be approved", async () => {
  await confirmPan();
  const id = await addProvenAccount("RAJESH KUMAR HUF");

  const res = await decide({ payoutAccountId: id, decision: "APPROVE" });

  expect(res.status).toBe(422);
  expect((await res.json()).code).toBe("DOCUMENT_REQUIRED");
  expect(await accountRow(id)).toMatchObject({ isVerified: false });
});

it("the bank's failed answer to the validation an account waits on ends the wait, once", async () => {
  await confirmPan();
  const id = await addBankAccount("SUNITA DEVI");
  mockBank.answersLater = true;
  expect((await reverify(id)).status).toBe(200);
  const awaited = mockBank.lastValidationId;
  expect(await waitOf(id)).toBe(awaited);
  const { razorpayFundAccId } = await prisma.payoutAccount.findUniqueOrThrow({
    where: { id },
    select: { razorpayFundAccId: true },
  });
  const failed = {
    id: awaited,
    status: "failed",
    reference_id: expert.expertProfileId,
    fund_account: { id: razorpayFundAccId ?? "", account_type: "bank_account" },
    validation_results: {
      account_status: "invalid" as const,
      registered_name: null,
    },
  };

  await handleFundAccountValidationWebhook(
    "fund_account.validation.failed",
    failed,
  );
  await handleFundAccountValidationWebhook(
    "fund_account.validation.failed",
    failed,
  );

  expect(await waitOf(id)).toBeNull();
  expect(await accountRow(id)).toEqual({
    nameCheck: null,
    isVerified: false,
    nameMatchScore: null,
  });
});
