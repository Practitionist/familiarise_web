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
 *     dunningSuspended: boolean,
 *     dunningSuspendedInvoiceNumber: string | null,
 *     fundingSource: FundingSource | null,
 *     monthToDate: { net: number, paymentCount: number },
 *     outstanding: { amount: number, invoiceCount: number },
 *     unusedCreditPaise: number,
 *     nextToPay: { id, invoiceNumber, status, dueDate, amountPaise } | null,
 *     creditUsedPaise: number | null,
 *     pendingCharges: { amount: number, paymentCount: number } | null,
 *     walletLeftPaise: number,
 *     walletHeldPaise: number,
 *     walletPracticePaise: number,
 *     disputePause: { walletPaise: number, invoiceNumbers: string[], awaitingAmount: boolean } | null,
 *     memberPaid: boolean,
 *     paymentTermsDays: number,
 *     invoiceAddressProblem: string | null,
 *   }
 *
 * `monthToDate` counts only the org's own rails (WALLET/INVOICE/LICENSE) — a
 * member's card payment tagged to the org is not its spend — net of SUCCEEDED refunds.
 *
 * `outstanding` is what the unpaid invoices still owe, less credit notes and part
 * payments: the figure the invoice list and the Pay button use. `nextToPay` is the
 * one due first. `creditUsedPaise` is the exposure checkout holds against the limit.
 *
 * `unusedCreditPaise` is credit that earlier invoices left, which the next one uses by itself.
 *
 * `pendingCharges` is non-null only for an org billed by invoice, which accrues
 * until the monthly rollup; a licence accrues its extra sessions the same way.
 * Its amount is net of refund reversal legs, as the credit-limit exposure is.
 *
 * `walletLeftPaise` is wallet money on an org that pays another way (a refund that
 * came back later), and `memberPaid` keeps the pay-back list in reach after one.
 *
 * `walletHeldPaise` is wallet money an open bank dispute holds, and `disputePause` why a lost one stops new bookings
 * on the org's money: what is owed again, or that the bank has not said how much it took.
 * `walletPracticePaise` is wallet money from before the go-live moment, which no booking may spend.
 *
 * #1427/#1430 — `walletFrozen` and `dunningSuspended` were previously only
 * ever read inside checkout's own block predicates, so an org hit a wall at
 * the payment sheet with no earlier warning. They ride along here instead
 * of a separate endpoint because the page already fetches this route on
 * every billing-tab load.
 */

import { NextResponse, type NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { realPaymentWhere } from "@/lib/payments/go-live";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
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
import {
  memberPaidPaymentWhere,
  orgFundedPaymentWhere,
} from "@/lib/data/org-sponsored-seats";
import {
  readUnusedCreditPaise,
  outstandingPaiseByInvoice,
} from "@/lib/payments/billing/invoice-balance";
import {
  disputeHeldPaise,
  readDisputePause,
} from "@/lib/payments/wallet-dispute";
import { practiceWalletPaise } from "@/lib/payments/wallet-practice-money";
import {
  readInvoiceExposurePaise,
  readUnbilledAccrualPaise,
  suspendingInvoiceWhere,
} from "@/lib/payments/checkout/org-funding";
import { notEndedTestInvoiceWhere } from "@/lib/payments/billing/test-documents";
import {
  withAmountCurrency,
  withSettlementCurrency,
} from "@/lib/payments/settlement-currency";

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
    select: {
      id: true,
      fundingSource: true,
      creditLimitPaise: true,
      walletBalancePaise: true,
    },
  });
  const funding = billingAccount?.fundingSource ?? null;
  const accrues = funding === "INVOICE" || funding === "LICENSE";
  // Contract terms beyond the flat fee follow the role that reads contracts.
  const readsTerms = hasOrgPermission(access.member, "contracts.read");
  const readsMemberPaid = hasOrgPermission(
    access.member,
    "reimbursements.read",
  );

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
    unpaidInvoices,
    pendingAgg,
    pendingAccruedPaise,
    creditUsedPaise,
    memberPaid,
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
    prisma.organizationInvoice.findMany({
      where: {
        organizationId: orgId,
        status: { in: ["ISSUED", "OVERDUE"] },
        ...notEndedTestInvoiceWhere(),
      },
      orderBy: [{ dueDate: "asc" }, { id: "asc" }],
      select: {
        id: true,
        invoiceNumber: true,
        status: true,
        dueDate: true,
        totalPaise: true,
      },
    }),
    accrues
      ? prisma.payment.aggregate({
          where: {
            organizationId: orgId,
            billableToOrgInvoiceId: null,
            ...realPaymentWhere(),
            paymentStatus: "SUCCEEDED",
            legs: {
              some: {
                source: { in: ["INVOICE_ACCRUAL", "OVERAGE_INVOICE_ACCRUAL"] },
                amountPaise: { gt: 0 },
              },
            },
          },
          _count: { _all: true },
        })
      : Promise.resolve(null),
    accrues ? readUnbilledAccrualPaise(prisma, orgId) : Promise.resolve(0),
    funding === "INVOICE"
      ? readInvoiceExposurePaise(prisma, orgId)
      : Promise.resolve(null),
    // Paying members back is the org's only record of it, so any row keeps the list.
    funding === "PERSONAL" || !readsMemberPaid
      ? Promise.resolve(funding === "PERSONAL" && readsMemberPaid)
      : prisma.payment
          .findFirst({
            where: memberPaidPaymentWhere(orgId),
            select: { id: true },
          })
          .then((row) => row !== null),
    // Surface the active LICENSE contract + its BillingSubscription for
    // the Annual License panel on /billing. T5 (#756 GS-1) wires the
    // contract create flow to atomically insert a BillingSubscription;
    // this is the read side that displays it. We explicitly filter to
    // contracts that HAVE a subscription — an org with multiple ACTIVE
    // LICENSE contracts (e.g. older fee-less ones alongside a newer one
    // that captured the fee) should show the one with the actual
    // commercial value, not whichever has the most recent effectiveFrom.
    funding === "LICENSE"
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
                ratePerSeatPaise: true,
                activeSeatCount: true,
                currentCycleStart: true,
                currentCycleEnd: true,
                nextInvoiceAt: true,
              },
            },
          },
        })
      : Promise.resolve(null),
  ]);

  const owed = await outstandingPaiseByInvoice(prisma, unpaidInvoices);
  const unusedCreditPaise = await readUnusedCreditPaise(prisma, orgId);
  const next = unpaidInvoices.find((i) => (owed.get(i.id) ?? 0) > 0);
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
          where: suspendingInvoiceWhere(orgId),
          select: { invoiceNumber: true },
          orderBy: { dueDate: "asc" },
        })
      : Promise.resolve(null),
  ]);

  const disputePause = await readDisputePause(prisma, orgId);
  const walletHeldPaise = await disputeHeldPaise(
    prisma,
    orgId,
    billingAccount?.walletBalancePaise ?? 0,
  );
  const walletPracticePaise = Math.min(
    await practiceWalletPaise(prisma, orgId),
    billingAccount?.walletBalancePaise ?? 0,
  );

  return NextResponse.json(
    withAmountCurrency({
      disputePause,
      walletHeldPaise,
      walletPracticePaise,
      walletFrozen,
      dunningSuspended: suspendingInvoice !== null,
      dunningSuspendedInvoiceNumber: suspendingInvoice?.invoiceNumber ?? null,
      fundingSource: funding,
      // null = unlimited (#777 §B credit-limit visibility).
      creditLimitPaise: billingAccount?.creditLimitPaise ?? null,
      monthToDate: withSettlementCurrency({
        net:
          sumPaise(monthAgg._sum.amountPaise) -
          sumPaise(monthRefundAgg._sum.amountPaise),
        paymentCount: monthAgg._count._all,
      }),
      outstanding: withSettlementCurrency({
        amount: [...owed.values()].reduce((sum, paise) => sum + paise, 0),
        invoiceCount: unpaidInvoices.length,
      }),
      unusedCreditPaise,
      nextToPay: next
        ? {
            id: next.id,
            invoiceNumber: next.invoiceNumber,
            status: next.status,
            dueDate: next.dueDate.toISOString(),
            amountPaise: owed.get(next.id) ?? 0,
          }
        : null,
      creditUsedPaise,
      walletLeftPaise:
        funding === "WALLET" ? 0 : (billingAccount?.walletBalancePaise ?? 0),
      memberPaid,
      pendingCharges: pendingAgg
        ? withSettlementCurrency({
            amount: pendingAccruedPaise,
            paymentCount: pendingAgg._count._all,
          })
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
                  ...(readsTerms && {
                    ratePerSeatPaise:
                      licenseContract.subscription.ratePerSeatPaise,
                    activeSeatCount:
                      licenseContract.subscription.activeSeatCount,
                  }),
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
    }),
  );
}
