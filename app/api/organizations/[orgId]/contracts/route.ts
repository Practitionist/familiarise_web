/**
 * GET  /api/organizations/[orgId]/contracts
 * POST /api/organizations/[orgId]/contracts
 *
 * Contracts are the negotiated commercial relationship between an org
 * and Familiarise. Every Program hangs off a Contract; every Invoice
 * optionally references one for audit. Only OWNERs can create contracts
 * — creating one has budget implications and can't be unlocked by a
 * MAINTAINER without an explicit promotion.
 */

import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { createContractInTx } from "@/lib/enterprise/create-contract";
import { licenceSetByUs } from "@/lib/enterprise/licence-period";
import {
  withSettlementCurrency,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";
import { holdFundingSource } from "@/lib/enterprise/funding-switch";
import {
  ContractStatusSchema,
  CreateContractBodySchema,
} from "@/schemas/contracts";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "contracts.read",
    canSponsor: true,
  });
  if (access.error) return access.error;

  const url = new URL(req.url);
  const statusRaw = url.searchParams.get("status");
  const status = statusRaw ? ContractStatusSchema.safeParse(statusRaw) : null;

  const contracts = await prisma.contract.findMany({
    relationLoadStrategy: "join",
    where: {
      organizationId: orgId,
      ...(status?.success ? { status: status.data } : {}),
    },
    include: {
      billingAccount: {
        select: { id: true, fundingSource: true },
      },
      purchaseOrder: {
        select: { id: true, poNumber: true, status: true },
      },
      programs: {
        select: { id: true, name: true, type: true, status: true },
      },
      subscription: {
        select: {
          id: true,
          model: true,
          cycle: true,
          flatFeePaise: true,
          ratePerSeatPaise: true,
          activeSeatCount: true,
          startsAt: true,
        },
      },
      _count: { select: { programs: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json(
    withAmountCurrency({
      data: contracts.map((c) => ({
        ...c,
        billingAccount: withSettlementCurrency(c.billingAccount),
        supersededByContractId: c.supersededByContractId ?? null,
        supersededAt: c.supersededAt ?? null,
        supersessionReason: c.supersessionReason ?? null,
      })),
    }),
  );
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  // Contracts are commercial agreements — nothing should bind the
  // platform to an org that hasn't cleared verification yet.
  const access = await requireOrgAccess(orgId, {
    permission: "contracts.manage",
    canSponsor: true,
    requireActive: true,
  });
  if (access.error) return access.error;

  const raw = await req.json().catch(() => null);
  const parsed = CreateContractBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;

  // BillingAccount ownership check — the caller can only link contracts
  // to a BillingAccount owned by the same org they're admin of. A stolen
  // BillingAccount id from another tenant is rejected here rather than
  // hitting a FK error later.
  const billingAccount = await prisma.billingAccount.findUnique({
    where: { id: body.billingAccountId },
    select: { ownerOrgId: true, fundingSource: true },
  });
  if (!billingAccount || billingAccount.ownerOrgId !== orgId) {
    return NextResponse.json(
      { error: "BillingAccount does not belong to this organization" },
      { status: 400 },
    );
  }

  // A licence and its fee are the platform's to set, and every contract on a
  // licence account is a licence one. Renewing keeps the one in force.
  const namesLicence =
    body.licenseModel !== undefined ||
    body.licenseCycle !== undefined ||
    body.licenseFeePaise !== undefined ||
    body.licenseRatePerSeatPaise !== undefined;
  if (namesLicence || billingAccount.fundingSource === "LICENSE") {
    const refused = licenceSetByUs();
    return NextResponse.json(
      { error: refused.message, code: refused.code },
      { status: refused.httpStatus },
    );
  }

  if (
    access.org.requiresPO &&
    body.status === "ACTIVE" &&
    !body.purchaseOrderId
  ) {
    return NextResponse.json(
      {
        error:
          "This organisation needs a purchase order on every signed contract. Attach an active purchase order and try again.",
        code: "PO_REQUIRED",
      },
      { status: 409 },
    );
  }

  if (body.purchaseOrderId) {
    const po = await prisma.purchaseOrder.findUnique({
      where: { id: body.purchaseOrderId },
      select: { organizationId: true },
    });
    if (!po || po.organizationId !== orgId) {
      return NextResponse.json(
        { error: "PurchaseOrder does not belong to this organization" },
        { status: 400 },
      );
    }
  }

  const contract = await prisma.$transaction(async (tx) => {
    // The licence check above holds only while the organisation still pays that way.
    if (
      !(await holdFundingSource(
        tx,
        body.billingAccountId,
        billingAccount.fundingSource,
      ))
    ) {
      return null;
    }
    return createContractInTx(tx, {
      organizationId: orgId,
      actorOrgMembershipId: access.member.id,
      billingAccountId: body.billingAccountId,
      purchaseOrderId: body.purchaseOrderId ?? null,
      status: body.status,
      effectiveFrom: body.effectiveFrom,
      effectiveTo: body.effectiveTo ?? null,
      paymentTermsDays: body.paymentTermsDays,
      autoRenew: body.autoRenew,
    });
  });

  if (!contract) {
    return NextResponse.json(
      {
        error:
          "How the organisation pays has just changed. Reload the page and check the contract’s terms.",
        code: "FUNDING_SOURCE_CHANGED",
      },
      { status: 409 },
    );
  }
  return NextResponse.json({ contract }, { status: 201 });
}
