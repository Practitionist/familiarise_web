/**
 * GET /api/organizations/[orgId]/billing
 *
 * Aggregated billing snapshot for the unified Billing dashboard. All
 * sums are computed via DB-side `aggregate({ _sum })` so the response
 * stays O(1) regardless of org volume — no in-memory `.reduce` loops
 * over invoice/payment lists.
 *
 * Shape (consumed by `BillingPageClient.fetchBilling`):
 *   {
 *     walletFrozen: boolean,
 *     walletFrozenReason: string | null,
 *     dunningSuspended: boolean,
 *     dunningSuspendedInvoiceNumber: string | null,
 *     fundingSource: FundingSource | null,
 *     monthToDate: { net: number, paymentCount: number },
 *     outstanding: { amount: number, invoiceCount: number },
 *     pendingCharges: { amount: number, paymentCount: number } | null,
 *     paymentTermsDays: number,
 *     invoiceAddressProblem: string | null,
 *   }
 *
 * `monthToDate` counts only the org's own rails (WALLET/INVOICE/LICENSE) — a
 * member's card payment tagged to the org is not its spend — net of SUCCEEDED refunds.
 *
 * `pendingCharges` is non-null only for INVOICE-funded orgs (where
 * Payment rows accrue with `billableToOrgInvoiceId = null` until the
 * monthly cron rolls them into an OrganizationInvoice). Its amount is net of
 * refund reversal legs, the same figure the credit-limit exposure reads.
 *
 * #1427/#1430 — `walletFrozen` and `dunningSuspended` were previously only
 * ever read inside checkout's own block predicates, so an org hit a wall at
 * the payment sheet with no earlier warning. They ride along here instead
 * of a separate endpoint because the page already fetches this route on
 * every billing-tab load.
 */

import { NextResponse, type NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { orgBuyerCountry } from "@/lib/compliance/gst";
import { istDateKey, istMonthStart } from "@/lib/compliance/ist-period";
import {
  buyerAddressProblem,
  INVOICE_PARTIES_ORG_SELECT,
  invoiceParties,
} from "@/lib/payments/billing/invoice-parties";
import { sumPaise } from "@/lib/payments/utils/money";
import { isWalletFrozen } from "@/lib/payments/wallet-freeze";
import { ENABLE_DUNNING_SUSPEND } from "@/lib/feature-flags";
import { orgFundedPaymentWhere } from "@/lib/data/org-sponsored-seats";
import { readUnbilledAccrualPaise } from "@/lib/payments/checkout/org-funding";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "billing.read",
    canSponsor: true,
  });
  if (access.error) return access.error;

  const billingAccount = await prisma.billingAccount.findFirst({
    where: { ownerOrgId: orgId },
    // creditLimitPaise drives the INVOICE credit-limit visibility line.
    select: { id: true, fundingSource: true, creditLimitPaise: true },
  });

  // Month-to-date is the IST calendar month.
  const startOfMonth = istMonthStart(istDateKey().slice(0, 7));

  const monthOrgSpend = {
    ...orgFundedPaymentWhere(orgId),
    paymentStatus: "SUCCEEDED",
    createdAt: { gte: startOfMonth },
  } satisfies Prisma.PaymentWhereInput;

  const [
    monthAgg,
    monthRefundAgg,
    outstandingAgg,
    pendingAgg,
    pendingAccruedPaise,
    licenseContract,
  ] = await Promise.all([
    prisma.payment.aggregate({
      where: monthOrgSpend,
      _sum: { amountPaise: true },
      _count: { _all: true },
    }),
    prisma.refund.aggregate({
      where: { status: "SUCCEEDED", payment: monthOrgSpend },
      _sum: { amountPaise: true },
    }),
    prisma.organizationInvoice.aggregate({
      where: {
        organizationId: orgId,
        status: { in: ["ISSUED", "OVERDUE"] },
      },
      _sum: { totalPaise: true },
      _count: { _all: true },
    }),
    billingAccount?.fundingSource === "INVOICE"
      ? prisma.payment.aggregate({
          where: {
            organizationId: orgId,
            billingAccountId: billingAccount.id,
            billableToOrgInvoiceId: null,
            paymentStatus: "SUCCEEDED",
          },
          _count: { _all: true },
        })
      : Promise.resolve(null),
    billingAccount?.fundingSource === "INVOICE"
      ? readUnbilledAccrualPaise(prisma, orgId)
      : Promise.resolve(0),
    // Surface the active LICENSE contract + its BillingSubscription for
    // the Annual License panel on /billing. T5 (#756 GS-1) wires the
    // contract create flow to atomically insert a BillingSubscription;
    // this is the read side that displays it. We explicitly filter to
    // contracts that HAVE a subscription — an org with multiple ACTIVE
    // LICENSE contracts (e.g. older fee-less ones alongside a newer one
    // that captured the fee) should show the one with the actual
    // commercial value, not whichever has the most recent effectiveFrom.
    billingAccount?.fundingSource === "LICENSE"
      ? prisma.contract.findFirst({
          where: {
            organizationId: orgId,
            status: "ACTIVE",
            subscription: { isNot: null },
          },
          orderBy: { effectiveFrom: "desc" },
          select: {
            id: true,
            effectiveFrom: true,
            effectiveTo: true,
            autoRenew: true,
            subscription: {
              select: {
                model: true,
                cycle: true,
                flatFeePaise: true,
                currentCycleStart: true,
                currentCycleEnd: true,
                nextInvoiceAt: true,
              },
            },
          },
        })
      : Promise.resolve(null),
  ]);

  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: {
      paymentTermsDays: true,
      dataResidencyRegion: true,
      ...INVOICE_PARTIES_ORG_SELECT,
    },
  });

  // #1427/#1430 — resolve the two silent-block states next to the account
  // read the page already makes, so the client never has to special-case a
  // failed checkout to learn about them. Freeze lives in SystemEvent (#837);
  // dunning lives on the oldest OVERDUE invoice's stamp (#812, flag-gated).
  const [walletFrozen, suspendingInvoice] = await Promise.all([
    billingAccount
      ? isWalletFrozen(prisma, billingAccount.id)
      : Promise.resolve(false),
    ENABLE_DUNNING_SUSPEND
      ? prisma.organizationInvoice.findFirst({
          where: {
            organizationId: orgId,
            status: "OVERDUE",
            dunningSuspendedAt: { not: null },
          },
          select: { invoiceNumber: true },
          orderBy: { dueDate: "asc" },
        })
      : Promise.resolve(null),
  ]);

  return NextResponse.json({
    walletFrozen,
    walletFrozenReason: walletFrozen
      ? "Wallet spend is paused pending a balance-reconciliation review."
      : null,
    dunningSuspended: suspendingInvoice !== null,
    dunningSuspendedInvoiceNumber: suspendingInvoice?.invoiceNumber ?? null,
    fundingSource: billingAccount?.fundingSource ?? null,
    // null = unlimited (#777 §B credit-limit visibility).
    creditLimitPaise: billingAccount?.creditLimitPaise ?? null,
    monthToDate: {
      net:
        sumPaise(monthAgg._sum.amountPaise) -
        sumPaise(monthRefundAgg._sum.amountPaise),
      paymentCount: monthAgg._count._all,
    },
    outstanding: {
      amount: sumPaise(outstandingAgg._sum.totalPaise),
      invoiceCount: outstandingAgg._count._all,
    },
    pendingCharges: pendingAgg
      ? {
          amount: pendingAccruedPaise,
          paymentCount: pendingAgg._count._all,
        }
      : null,
    paymentTermsDays: org?.paymentTermsDays ?? 30,
    // The copy the issue itself refuses with; null when the address can be printed.
    invoiceAddressProblem: org
      ? (buyerAddressProblem(invoiceParties(org, null), orgBuyerCountry(org))
          ?.message ?? null)
      : null,
    licenseContract: licenseContract
      ? {
          id: licenseContract.id,
          effectiveFrom: licenseContract.effectiveFrom.toISOString(),
          effectiveTo: licenseContract.effectiveTo?.toISOString() ?? null,
          autoRenew: licenseContract.autoRenew,
          subscription: licenseContract.subscription
            ? {
                model: licenseContract.subscription.model,
                cycle: licenseContract.subscription.cycle,
                flatFeePaise: licenseContract.subscription.flatFeePaise,
                currentCycleStart:
                  licenseContract.subscription.currentCycleStart.toISOString(),
                currentCycleEnd:
                  licenseContract.subscription.currentCycleEnd.toISOString(),
                nextInvoiceAt:
                  licenseContract.subscription.nextInvoiceAt.toISOString(),
              }
            : null,
        }
      : null,
  });
}
