/** The organisations that pay for their members' sessions: from a wallet, or by monthly invoice. */
import type { FundingSource, Prisma, PrismaClient } from "@prisma/client";

import { COMPANY_INFO, REGISTERED_OFFICE } from "../../../lib/company";
import { ledgerAccountId } from "../../../lib/payments/ledger/post";

import { PLATFORM_GSTIN } from "./local-env";
import {
  BILLED_ORGANISATION,
  BILLED_OWNER,
  EXTRA_EXPERT,
  EXTRA_MEMBER,
  EXTRA_PLAN,
  INVOICE_ORGANISATION,
  INVOICE_OWNER,
  ISSUED_INVOICE,
  TOP_UP_ORGANISATION,
  TOP_UP_OWNER,
  WALLET_EXPERT,
  WALLET_MEMBER,
  WALLET_ORGANISATION,
  WALLET_OWNER,
  WALLET_PLAN,
} from "./people";

type Person = { name: string; email: string; phone?: string };
type Plan = { title: string; pricePaise: number; durationInHours: number };
type Fixture = {
  learner: (who: Person) => Promise<{ id: string }>;
  expert: (who: Person, plan: Plan) => Promise<{ id: string }>;
};
type Account = Awaited<ReturnType<typeof payingOrganisation>>;

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAway = (days: number) => new Date(Date.now() + days * DAY_MS);

/** An active organisation, its owner and the account its sessions are paid from. */
async function payingOrganisation(
  db: PrismaClient,
  { name, slug }: { name: string; slug: string },
  ownerId: string,
  account: { fundingSource: FundingSource; walletBalancePaise?: number },
) {
  const organisation = await db.organization.create({
    data: {
      name,
      slug,
      status: "ACTIVE",
      canSponsor: true,
      canHost: false,
      orgMemberships: { create: { userId: ownerId, role: "OWNER" } },
      // Being billed by invoice needs a domain the organisation proved is its own.
      domainClaims: {
        create: { domain: `${slug}.example.invalid`, verifiedAt: new Date() },
      },
      taxInfo: {
        create: {
          legalName: `${name} Private Limited`,
          gstStateCode: "29",
          registeredAddressLine1: "12 Residency Road",
          registeredCity: "Bengaluru",
          registeredPostalCode: "560025",
          registeredCountryCode: "IN",
        },
      },
    },
    include: { taxInfo: true },
  });
  const billing = await db.billingAccount.create({
    data: {
      ownerOrgId: organisation.id,
      billingEmail: `billing@${slug}.example.invalid`,
      ...account,
    },
  });
  await db.organization.update({
    where: { id: organisation.id },
    data: { billingAccountId: billing.id },
  });
  return { organisation, billing };
}

/** Puts a learner on a program that covers one-to-one sessions up to an amount of money. */
async function sponsoredLearner(
  db: PrismaClient,
  { organisation, billing }: Account,
  userId: string,
  pool: Omit<Prisma.CreditPoolConfigCreateWithoutProgramInput, "cycle">,
) {
  const learner = await db.learnerProfile.findUniqueOrThrow({
    where: { userId },
    select: { id: true },
  });
  const membership = await db.orgMembership.create({
    data: {
      userId,
      organizationId: organisation.id,
      role: "MEMBER",
      persona: "LEARNER",
      learnerProfileId: learner.id,
    },
  });
  await db.contract.create({
    data: {
      organizationId: organisation.id,
      billingAccountId: billing.id,
      status: "ACTIVE",
      signedAt: daysAway(-1),
      effectiveFrom: daysAway(-1),
      programs: {
        create: {
          type: "CREDIT_POOL",
          name: "Career coaching",
          coveredPlanTypes: ["CONSULTATION"],
          creditPoolConfig: { create: { cycle: "MONTHLY", ...pool } },
          assignments: {
            create: {
              orgMembershipId: membership.id,
              periodStart: daysAway(-1),
              periodEnd: daysAway(29),
            },
          },
        },
      },
    },
  });
}

/** One balanced journal between the organisation's account and the platform's own. */
async function postJournal(
  db: PrismaClient,
  journal: Pick<
    Prisma.LedgerTransactionUncheckedCreateInput,
    "idempotencyKey" | "kind" | "invoiceId"
  >,
  lines: (Pick<
    Prisma.LedgerEntryUncheckedCreateInput,
    "direction" | "amountPaise"
  > &
    Parameters<typeof ledgerAccountId>[0])[],
) {
  await db.ledgerAccount.createMany({
    data: lines.map(({ kind, organizationId }) => ({
      id: ledgerAccountId({ kind, organizationId }),
      kind,
      organizationId,
    })),
    skipDuplicates: true,
  });
  await db.ledgerTransaction.create({
    data: {
      ...journal,
      entries: {
        create: lines.map(({ direction, amountPaise, ...account }) => ({
          accountId: ledgerAccountId(account),
          direction,
          amountPaise,
        })),
      },
    },
  });
}

/** Money already in the wallet: an earlier payment into it, confirmed and in the ledger. */
async function openingBalance(
  db: PrismaClient,
  { organisation, billing }: Account,
  amountPaise: number,
) {
  const key = `opening-${organisation.slug}`;
  await db.walletTopUp.create({
    data: {
      billingAccountId: billing.id,
      clientIdempotencyKey: key,
      amountPaise,
      status: "CONFIRMED",
      capturedAt: daysAway(-1),
      confirmedAt: daysAway(-1),
    },
  });
  await postJournal(db, { idempotencyKey: `topup:${key}`, kind: "TOPUP" }, [
    { kind: "GATEWAY_CLEARING", direction: "DEBIT", amountPaise },
    {
      kind: "WALLET",
      organizationId: organisation.id,
      direction: "CREDIT",
      amountPaise,
    },
  ]);
}

/** An invoice sent today and not yet paid, with its receivable in the ledger. */
async function issuedInvoice(
  db: PrismaClient,
  { organisation, billing }: Account,
) {
  const { invoiceNumber, subtotalPaise, igstPaise } = ISSUED_INVOICE;
  const totalPaise = subtotalPaise + igstPaise;
  const { taxInfo } = organisation;
  const invoice = await db.organizationInvoice.create({
    data: {
      organizationId: organisation.id,
      billingAccountId: billing.id,
      invoiceNumber,
      fiscalYear: 2026,
      status: "ISSUED",
      subtotalPaise,
      igstPaise,
      totalPaise,
      placeOfSupply: taxInfo?.gstStateCode,
      buyerLegalName: taxInfo?.legalName,
      buyerAddressLine1: taxInfo?.registeredAddressLine1,
      buyerCity: taxInfo?.registeredCity,
      buyerPostalCode: taxInfo?.registeredPostalCode,
      buyerCountryCode: taxInfo?.registeredCountryCode,
      buyerStateCode: taxInfo?.gstStateCode,
      supplierName: COMPANY_INFO.name,
      supplierGstin: PLATFORM_GSTIN,
      supplierAddress: COMPANY_INFO.registeredAddress,
      supplierStateCode: REGISTERED_OFFICE.stateCode,
      issuedAt: new Date(),
      dueDate: daysAway(30),
      lineItems: {
        create: {
          description: "Leadership workshop",
          quantity: 1,
          unitPricePaise: subtotalPaise,
        },
      },
    },
  });
  await postJournal(
    db,
    {
      idempotencyKey: `invoice-issued:${invoice.id}`,
      kind: "INVOICE_ISSUED",
      invoiceId: invoice.id,
    },
    [
      {
        kind: "ORG_RECEIVABLE",
        organizationId: organisation.id,
        direction: "DEBIT",
        amountPaise: totalPaise,
      },
      { kind: "PLATFORM_FEE", direction: "CREDIT", amountPaise: subtotalPaise },
      { kind: "GST_PAYABLE", direction: "CREDIT", amountPaise: igstPaise },
    ],
  );
}

export async function seedOrganisations(
  db: PrismaClient,
  { learner, expert }: Fixture,
): Promise<void> {
  const organisation = async (
    terms: { name: string; slug: string },
    owner: Person,
    account: Parameters<typeof payingOrganisation>[3],
  ) => payingOrganisation(db, terms, (await learner(owner)).id, account);

  await organisation(TOP_UP_ORGANISATION, TOP_UP_OWNER, {
    fundingSource: "WALLET",
  });

  const { walletPaise } = WALLET_ORGANISATION;
  const wallet = await organisation(WALLET_ORGANISATION, WALLET_OWNER, {
    fundingSource: "WALLET",
    walletBalancePaise: walletPaise,
  });
  await openingBalance(db, wallet, walletPaise);
  await sponsoredLearner(db, wallet, (await learner(WALLET_MEMBER)).id, {
    creditBudgetPaise: 1_000_000,
  });
  await expert(WALLET_EXPERT, WALLET_PLAN);

  const { creditBudgetPaise, overageSurchargeBps } = INVOICE_ORGANISATION;
  const invoiced = await organisation(INVOICE_ORGANISATION, INVOICE_OWNER, {
    fundingSource: "INVOICE",
  });
  await sponsoredLearner(db, invoiced, (await learner(EXTRA_MEMBER)).id, {
    creditBudgetPaise,
    overageBehavior: "CHARGE_MEMBER",
    overageSurchargeBps,
    maxOveragePerCyclePaise: 500_000,
  });
  await expert(EXTRA_EXPERT, EXTRA_PLAN);

  await issuedInvoice(
    db,
    await organisation(BILLED_ORGANISATION, BILLED_OWNER, {
      fundingSource: "INVOICE",
    }),
  );
}
