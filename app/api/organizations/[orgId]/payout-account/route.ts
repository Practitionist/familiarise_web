/**
 * GET /api/organizations/[orgId]/payout-account
 * PUT /api/organizations/[orgId]/payout-account
 *
 * Hosting-side bank/payout credentials (canHost=true orgs). The record is
 * 1:1 with Organization — a PUT either creates or updates. The full account
 * number is forwarded to RazorpayX and never stored (#1771 row 7); the
 * last-four and status flow is what UI surfaces render.
 *
 * Verification lifecycle (`status`) moves PENDING_VERIFICATION → VERIFIED
 * through a side-channel (Razorpay contact + fund-account creation). This
 * endpoint only writes the raw record; the verification job flips status.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import {
  getRazorpayPayoutsService,
  isRazorpayPayoutsConfigured,
} from "@/lib/payments/payouts/razorpay-payouts";
import { transitionOrgPayoutAccount } from "@/lib/enterprise/transitions";
import { requireFreshSession } from "@/lib/auth/step-up";
import { PAYOUT_ACCOUNT_COOLING_OFF_MS } from "@/lib/payments/payouts/payout-requirements";
import {
  prepareAccountChangedNotice,
  sendAccountChangedNotice,
  stageAccountChangedNotice,
  orgHasAccruedEarnings,
  orgPayoutFreezeUrl,
} from "@/lib/payments/payouts/payout-account-change";

const UpsertBodySchema = z.object({
  accountHolderName: z.string().min(1).max(200),
  // Full account number — sent to RazorpayX only. Last-four is derived.
  accountNumber: z.string().min(4).max(34),
  bankName: z.string().min(1).max(120),
  ifscCode: z.string().length(11).optional(),
  routingNumber: z.string().min(1).max(20).nullable().optional(),
  swiftCode: z.string().min(8).max(11).nullable().optional(),
});

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  // #1527 decision 1 — the Payouts › Payout account tab's grant.
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "payouts.read",
  });
  if (access.error) return access.error;

  if (!access.org.canHost) {
    return NextResponse.json(
      { error: "Organization does not host (canHost=false)" },
      { status: 404 },
    );
  }

  const payoutAccount = await prisma.organizationPayoutAccount.findUnique({
    where: { organizationId: orgId },
    select: {
      id: true,
      accountHolderName: true,
      accountNumberLast4: true,
      bankName: true,
      ifscCode: true,
      routingNumber: true,
      swiftCode: true,
      razorpayContactId: true,
      razorpayFundAccountId: true,
      status: true,
      verifiedAt: true,
      payoutsAllowedFromAt: true,
      payoutsFrozenAt: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  if (!payoutAccount) {
    return NextResponse.json(
      { payoutAccount: null, exists: false },
      { status: 200 },
    );
  }
  return NextResponse.json({ payoutAccount, exists: true });
}

/**
 * Creates the contact and fund account, runs the penny drop, binds the ids to
 * the bank-detail revision, and verifies via the guarded CAS on "valid". All
 * failures are non-fatal by design.
 */
async function provisionAndVerifyOrgPayoutAccount(ctx: {
  orgId: string;
  actorOrgMembershipId: string;
  upsertedId: string;
  upsertedVersion: number;
  accountHolderName: string;
  billingEmail: string;
  ifscCode: string | null;
  accountNumber: string;
  last4: string;
}): Promise<void> {
  const {
    orgId,
    actorOrgMembershipId,
    upsertedId,
    upsertedVersion,
    accountHolderName,
    billingEmail,
    ifscCode,
    accountNumber,
    last4,
  } = ctx;
  if (!isRazorpayPayoutsConfigured() || !ifscCode) return;

  try {
    const svc = getRazorpayPayoutsService();
    const contact = await svc.createContact({
      name: accountHolderName,
      email: billingEmail,
      type: "vendor",
      referenceId: orgId,
    });
    const fund = await svc.createFundAccount({
      contactId: contact.id,
      accountType: "bank_account",
      bankAccount: {
        name: accountHolderName,
        ifsc: ifscCode,
        accountNumber,
      },
    });
    const validation = await svc.validateBankAccount(fund.id);

    // Bind BOTH writes to the bank-detail revision this request created: a
    // second PUT landing while our Razorpay calls are in flight must never
    // receive stale ids or an unearned VERIFIED stamp.
    await prisma.organizationPayoutAccount.updateMany({
      where: { id: upsertedId, version: upsertedVersion },
      data: {
        razorpayContactId: contact.id,
        razorpayFundAccountId: fund.id,
      },
    });
    if (validation.accountStatus === "valid") {
      await prisma.$transaction(async (tx) => {
        await transitionOrgPayoutAccount(tx, {
          where: { id: upsertedId, version: upsertedVersion },
          to: "VERIFIED",
          data: { verifiedAt: new Date() },
          audit: {
            organizationId: orgId,
            actorOrgMembershipId,
            category: "PAYOUT",
            action: AUDIT_ACTIONS.PAYOUT.PAYOUT_ACCOUNT_UPDATED,
            description: "Payout account verified via RazorpayX penny-drop",
            details: { fundAccountId: fund.id, last4 },
          },
        });
      });
    }
  } catch (err) {
    // Non-fatal: bank-detail upsert succeeded; verification retries later.
    console.error("[org-payout-account] penny-drop error:", err);
  }
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "payouts.account.manage",
    requireActive: true,
  });
  if (access.error) return access.error;
  const stale = requireFreshSession(access.session);
  if (stale) return stale;

  if (!access.org.canHost) {
    return NextResponse.json(
      {
        error:
          "Organization does not host. Enable canHost before setting a payout account.",
      },
      { status: 409 },
    );
  }

  const raw = await req.json().catch(() => null);
  const parsed = UpsertBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;

  // Bank data is reference-only: the full number goes to RazorpayX once and is never stored.
  const last4 = body.accountNumber.slice(-4);

  const owners = await prisma.orgMembership.findMany({
    where: { organizationId: orgId, status: "ACTIVE", role: "OWNER" },
    select: { userId: true },
  });
  const notice = await prepareAccountChangedNotice(
    owners.map((o) => o.userId),
    orgPayoutFreezeUrl(orgId),
  );

  const { upserted, emails } = await prisma.$transaction(async (tx) => {
    const existing = await tx.organizationPayoutAccount.findUnique({
      where: { organizationId: orgId },
    });
    const payoutsAllowedFromAt = new Date(
      Date.now() + PAYOUT_ACCOUNT_COOLING_OFF_MS,
    );
    // Only a first account, added before any money accrued, skips cooling-off.
    const firstAccountWaits =
      !existing && (await orgHasAccruedEarnings(tx, orgId));

    // Every submission is a new destination: only the last four digits are kept, so
    // one can never be shown to match the account it replaces.
    const next = await tx.organizationPayoutAccount.upsert({
      where: { organizationId: orgId },
      create: {
        organizationId: orgId,
        accountHolderName: body.accountHolderName,
        accountNumberLast4: last4,
        bankName: body.bankName,
        ifscCode: body.ifscCode ?? null,
        routingNumber: body.routingNumber ?? null,
        swiftCode: body.swiftCode ?? null,
        status: "PENDING_VERIFICATION",
        ...(firstAccountWaits ? { payoutsAllowedFromAt } : {}),
      },
      update: {
        accountHolderName: body.accountHolderName,
        accountNumberLast4: last4,
        bankName: body.bankName,
        ifscCode: body.ifscCode ?? null,
        routingNumber: body.routingNumber ?? null,
        swiftCode: body.swiftCode ?? null,
        // CR #1234 r3.5 — each PUT revision gets a distinct version, or the
        // id+version CAS predicates below cannot tell revisions apart.
        version: { increment: 1 },
        status: "PENDING_VERIFICATION",
        verifiedAt: null,
        razorpayContactId: null,
        razorpayFundAccountId: null,
        payoutsAllowedFromAt,
      },
    });

    await tx.orgAuditLog.create({
      data: {
        organizationId: orgId,
        actorOrgMembershipId: access.member.id,
        // #1584 P1-AU01 — PAYOUT category: 7-year retention, not SETTINGS' 2.
        category: "PAYOUT",
        action: existing
          ? AUDIT_ACTIONS.PAYOUT.PAYOUT_ACCOUNT_UPDATED
          : AUDIT_ACTIONS.PAYOUT.PAYOUT_ACCOUNT_CREATED,
        description: existing
          ? "Payout account updated"
          : "Payout account created",
        details: {
          // Binds this row to the version it made: the last four digits can repeat.
          accountVersion: next.version,
          accountLast4: last4,
          bankName: body.bankName,
          ifscCode: body.ifscCode ?? null,
          verificationReset: existing !== null,
        },
      },
    });

    return {
      upserted: next,
      emails: await stageAccountChangedNotice(tx, notice),
    };
  });
  await sendAccountChangedNotice(emails);

  // #1230 — wire the dormant verification loop (see helper below).
  await provisionAndVerifyOrgPayoutAccount({
    orgId,
    actorOrgMembershipId: access.member.id,
    upsertedId: upserted.id,
    upsertedVersion: upserted.version,
    accountHolderName: body.accountHolderName,
    billingEmail: access.org.billingEmail ?? "",
    ifscCode: body.ifscCode ?? null,
    accountNumber: body.accountNumber,
    last4,
  });

  // CR #1234 r2 — respond with the POST-verification row: the transition
  // above may have flipped status/verifiedAt after `upserted` was read.
  const fresh = await prisma.organizationPayoutAccount.findUniqueOrThrow({
    where: { organizationId: orgId },
  });

  return NextResponse.json(
    {
      payoutAccount: {
        id: fresh.id,
        accountHolderName: fresh.accountHolderName,
        accountNumberLast4: fresh.accountNumberLast4,
        bankName: fresh.bankName,
        ifscCode: fresh.ifscCode,
        routingNumber: fresh.routingNumber,
        swiftCode: fresh.swiftCode,
        status: fresh.status,
        verifiedAt: fresh.verifiedAt,
        createdAt: fresh.createdAt,
        updatedAt: fresh.updatedAt,
      },
    },
    { status: 200 },
  );
}
