/**
 * The back office's licence door: sets up an organisation's licence, or changes
 * the fee of the one in force, in the caller's transaction. Organisations can do
 * neither (`licenceSetByUs`).
 */
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { istDayStart } from "@/lib/compliance/ist-period";
import { recordBillingAccountUpdate } from "@/lib/enterprise/billing-account-audit";
import { createContractInTx } from "@/lib/enterprise/create-contract";
import {
  assertFundingSwitchable,
  lockBillingAccount,
  switchedFunding,
} from "@/lib/enterprise/funding-switch";
import {
  announceReplacedContract,
  replaceContractInTx,
} from "@/lib/enterprise/replace-contract";
import { sameLicenceFee } from "@/lib/enterprise/licence-period";
import {
  ONBOARDING_EMAIL_TYPES,
  stageOrgContractAndSeatEmail,
} from "@/lib/email/senders/onboarding";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import { notifyOrgContractStatusChanged } from "@/lib/novu/org-workflows";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { unexpiredPurchaseOrder } from "@/lib/payments/billing/purchase-order-draw";
import {
  openLicenceDays,
  type LicenceSubscription,
} from "@/lib/payments/billing/used-licence";
import type { Tx } from "@/lib/prisma";
import { formatInvoiceDate } from "@/lib/time/invoice-date";
import { getAppUrl } from "@/lib/url";
import type { AdminLicence } from "@/schemas/contracts";

/** New contracts carry 30 days to pay unless the licence says otherwise. */
const PAYMENT_DAYS = 30;

export interface LicenceChange {
  contractId: string;
  billingAccountId: string;
  /** Sends the notices; run it after the commit. */
  announce: () => Promise<unknown>;
}

export async function setUpLicenceInTx(
  tx: Tx,
  args: {
    orgId: string;
    actorOrgMembershipId: string;
    licence: AdminLicence;
    /** The figure for the days used, as the last refusal gave it. */
    licenceBillPaise: number | undefined;
    /** The licence contract the person was looking at; null when there was none. */
    expectedContractId: string | null;
  },
): Promise<LicenceChange> {
  const { orgId, actorOrgMembershipId, licence } = args;
  const org = await tx.organization.findUnique({
    where: { id: orgId },
    select: {
      name: true,
      status: true,
      canSponsor: true,
      requiresPO: true,
      billingAccountId: true,
    },
  });
  if (!org?.billingAccountId) {
    throw new OpsRefusal(
      "BILLING_ACCOUNT_NOT_FOUND",
      "This organization has no billing account.",
      404,
    );
  }
  if (org.status !== "ACTIVE" || !org.canSponsor) {
    throw new OpsRefusal(
      "ORG_NOT_ACTIVE",
      "Only an active, sponsoring organization can have a licence.",
    );
  }
  await lockBillingAccount(tx, org.billingAccountId);
  const account = await tx.billingAccount.findUniqueOrThrow({
    where: { id: org.billingAccountId },
  });
  const inForce = await tx.contract.findFirst({
    where: { billingAccountId: account.id, status: "ACTIVE" },
    select: { id: true, subscription: true },
  });

  const licensed =
    account.fundingSource === "LICENSE" && inForce?.subscription
      ? inForce
      : null;
  // Read under the account's lock, so a change made meanwhile is never undone.
  if ((licensed?.id ?? null) !== args.expectedContractId) {
    throw new OpsRefusal(
      "LICENCE_CHANGED",
      "The licence has changed since you opened this. Close it, open it again and check the fee.",
      409,
    );
  }

  if (licensed?.subscription) {
    // Sent twice, the second request must not replace the contract again.
    if (sameLicenceFee(licensed.subscription, feeTerms(licence))) {
      throw new OpsRefusal(
        "LICENCE_UNCHANGED",
        "The licence already has this fee.",
      );
    }
    const replaced = await replaceContractInTx(tx, {
      orgId,
      contractId: licensed.id,
      body: newFee(licence, args.licenceBillPaise),
      actorOrgMembershipId,
      org,
      setsLicenceFee: true,
    });
    return {
      contractId: replaced.successor.id,
      billingAccountId: account.id,
      announce: () => announceReplacedContract(orgId, "AMENDMENT", replaced),
    };
  }

  // A billing account has one subscription; the new licence takes over an old
  // one that is over and fully invoiced.
  const old = await tx.billingSubscription.findUnique({
    where: { billingAccountId: account.id },
    include: { contract: { select: { status: true, effectiveTo: true } } },
  });
  const term = licenceTerm(licence);
  if (old) await assertLicenceOver(tx, old, term.effectiveFrom);

  if (account.fundingSource === "LICENSE") {
    if (inForce) {
      throw new OpsRefusal(
        "CONTRACT_OPEN",
        "A contract without a licence is in force. End it first.",
      );
    }
  } else {
    // Refuses anything still open on the way of paying it leaves.
    await assertFundingSwitchable(tx, account, "LICENSE");
    const switched = await tx.billingAccount.updateMany({
      where: {
        id: account.id,
        fundingSource: account.fundingSource,
        walletBalancePaise: account.walletBalancePaise,
      },
      data: switchedFunding(account, "LICENSE"),
    });
    if (switched.count !== 1) {
      throw new OpsRefusal(
        "BILLING_ACCOUNT_CONFLICT",
        "The billing account changed while this ran. Reload and retry.",
      );
    }
    await recordBillingAccountUpdate(tx, {
      organizationId: orgId,
      actorOrgMembershipId,
      before: account,
      after: { ...account, ...switchedFunding(account, "LICENSE") },
    });
  }

  const contract = await createContractInTx(tx, {
    organizationId: orgId,
    actorOrgMembershipId,
    billingAccountId: account.id,
    purchaseOrderId: await signingOrder(tx, orgId, org, licence),
    status: "ACTIVE",
    ...term,
    paymentTermsDays: licence.paymentTermsDays ?? PAYMENT_DAYS,
    autoRenew: licence.autoRenew ?? false,
    licence,
    ...(old && { reuses: old }),
  });

  const notices = await stageInForceNotices(tx, orgId, org.name, contract);
  return {
    contractId: contract.id,
    billingAccountId: account.id,
    announce: () => flushNotificationsAfter(notices, "org.licence.set-up"),
  };
}

const feeTerms = ({ model, cycle, feePaise }: AdminLicence) => ({
  model,
  cycle,
  flatFeePaise: model === "FLAT_FEE" ? feePaise : null,
  ratePerSeatPaise: model === "PER_SEAT" ? feePaise : null,
});

/** A fee change in force: an amendment from today, or a day given, on the new terms. */
function newFee(licence: AdminLicence, licenceBillPaise: number | undefined) {
  return {
    reason: "AMENDMENT" as const,
    effectiveFrom: licence.effectiveFrom ?? istDayStart(),
    licenseModel: licence.model,
    licenseCycle: licence.cycle,
    ...(licence.model === "PER_SEAT"
      ? { licenseRatePerSeatPaise: licence.feePaise }
      : { licenseFeePaise: licence.feePaise }),
    ...(licence.purchaseOrderId && {
      purchaseOrderId: licence.purchaseOrderId,
    }),
    licenceBillPaise,
  };
}

function licenceTerm(licence: AdminLicence) {
  const effectiveFrom = licence.effectiveFrom ?? istDayStart();
  const effectiveTo = licence.effectiveTo ?? null;
  if (effectiveTo && effectiveTo <= effectiveFrom) {
    throw new OpsRefusal(
      "INVALID_EFFECTIVE_WINDOW",
      "The end date must be after the start date.",
      400,
    );
  }
  return { effectiveFrom, effectiveTo };
}

/**
 * Refuses a new licence over one that isn't over, over days of the old one not
 * yet invoiced, or starting on days already invoiced.
 */
async function assertLicenceOver(
  tx: Tx,
  old: LicenceSubscription & {
    endsAt: Date | null;
    contract: { status: string; effectiveTo: Date | null };
  },
  start: Date,
): Promise<void> {
  const { status, effectiveTo } = old.contract;
  if (status !== "EXPIRED" && status !== "TERMINATED") {
    throw new OpsRefusal(
      "LICENCE_ALREADY_SET_UP",
      "This organisation’s licence is on a contract that isn’t over. End it, or delete the draft, first.",
    );
  }
  // Ended by hand, the licence stopped before its term did.
  const ends = [old.endsAt, effectiveTo].filter((end) => end !== null);
  const end = ends.length
    ? new Date(Math.min(...ends.map((at) => at.getTime())))
    : new Date();
  const open = await openLicenceDays(tx, old, end);
  if (open) {
    throw new OpsRefusal(
      "LICENCE_DAYS_NOT_INVOICED",
      `The last licence isn’t invoiced for ${formatInvoiceDate(open.from)} to ${formatInvoiceDate(open.lastDay)}. Invoice those days first, naming them, so none is lost.`,
    );
  }
  const last = await tx.organizationInvoice.findFirst({
    where: {
      billingAccountId: old.billingAccountId,
      contractId: { not: null },
      status: { notIn: ["VOID", "CANCELLED"] },
      billingCycleEnd: { not: null },
    },
    orderBy: { billingCycleEnd: "desc" },
    select: { billingCycleEnd: true },
  });
  const invoicedTo = last?.billingCycleEnd;
  if (invoicedTo && istDayStart(invoicedTo) > istDayStart(start)) {
    throw new OpsRefusal(
      "LICENCE_DAYS_ALREADY_INVOICED",
      `Licence days before ${formatInvoiceDate(invoicedTo)} are already invoiced. Start the new licence on that day or later.`,
    );
  }
}

/** The purchase order a signed contract carries; required where the organisation is. */
async function signingOrder(
  tx: Tx,
  orgId: string,
  org: { requiresPO: boolean },
  licence: AdminLicence,
): Promise<string | null> {
  const id = licence.purchaseOrderId;
  if (!id) {
    if (!org.requiresPO) return null;
    throw new OpsRefusal(
      "PO_REQUIRED",
      "This organisation needs a purchase order on every signed contract. Choose an active one.",
    );
  }
  const live = await tx.purchaseOrder.count({
    where: {
      id,
      organizationId: orgId,
      status: "ACTIVE",
      ...unexpiredPurchaseOrder(new Date()),
    },
  });
  if (live === 0) {
    throw new OpsRefusal(
      "PO_NOT_ACTIVE",
      "That purchase order is closed, expired or another organisation’s.",
    );
  }
  return id;
}

/** What signing a contract tells the organisation's owners and maintainers. */
async function stageInForceNotices(
  tx: Tx,
  orgId: string,
  orgName: string,
  contract: { id: string; effectiveFrom: Date },
) {
  const dashboardUrl = `${getAppUrl()}/dashboard/organization/${orgId}/contracts/${contract.id}`;
  const operators = await tx.orgMembership.findMany({
    where: {
      organizationId: orgId,
      status: "ACTIVE",
      role: { in: ["OWNER", "MAINTAINER"] },
    },
    select: { userId: true },
  });
  const bells =
    (await notifyOrgContractStatusChanged(
      orgId,
      {
        orgName,
        status: "ACTIVE",
        effectiveDate: contract.effectiveFrom.toISOString(),
        dashboardUrl,
      },
      { tx },
    )) ?? [];
  const rows = await stageOrgContractAndSeatEmail(tx, {
    recipientUserIds: operators.map((row) => row.userId),
    entityId: contract.id,
    kind: "CONTRACT_ACTIVATED",
    orgName,
    effectiveDate: contract.effectiveFrom,
    dashboardUrl,
  });
  return {
    bells,
    emails: [
      {
        rows: rows ?? [],
        emailType: ONBOARDING_EMAIL_TYPES.ORG_CONTRACT_AND_SEAT,
        budgetMs: EMAIL_BUDGET_MS.REQUEST,
      },
    ],
  };
}
