import type { FundingSource, PaymentLegSource, Prisma } from "@prisma/client";

/** The ways of paying whose organisation gets invoices after the fact, so a next one can use its credit. */
export const INVOICED_FUNDING_SOURCES: FundingSource[] = ["INVOICE", "LICENSE"];
export const isInvoiced = (source: FundingSource | null | undefined) =>
  !!source && INVOICED_FUNDING_SOURCES.includes(source);

/**
 * The legs an organisation's own money paid on. A card leg on a payment tagged to an
 * org is the member's money; an overage accrual rides its own child payment.
 * Type-only Prisma imports, so client components may import it.
 */
export const ORG_FUNDED_LEG_SOURCES = [
  "WALLET",
  "INVOICE_ACCRUAL",
  "LICENSE",
] as const satisfies readonly PaymentLegSource[];

/** A payment with a leg on an org-funded source. */
export function orgFundedLegsWhere(): Prisma.PaymentWhereInput {
  return { legs: { some: { source: { in: [...ORG_FUNDED_LEG_SOURCES] } } } };
}

/** A payment with no leg on an org-funded source. */
export function notOrgFundedLegsWhere(): Prisma.PaymentWhereInput {
  return { legs: { none: { source: { in: [...ORG_FUNDED_LEG_SOURCES] } } } };
}

const ORG_FUNDED: ReadonlySet<string> = new Set(ORG_FUNDED_LEG_SOURCES);

export function isOrgFundedLegs(
  legs: ReadonlyArray<{ source: string }> | null | undefined,
): boolean {
  return (legs ?? []).some((leg) => ORG_FUNDED.has(leg.source));
}
