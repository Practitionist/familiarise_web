/**
 * Where the organisation page sends an operator for the full list behind a
 * tab. Only the lists that read an organisation from their URL are linked:
 * Invoices & tax searches the organisation's name, and organisation payouts
 * take its id.
 */

const withQuery = (path: string, params: Record<string, string>) =>
  `${path}?${new URLSearchParams(params)}`;

/** Every invoice issued to the organisation, in Invoices & tax. */
export const orgInvoicesListHref = (basePath: string, orgName: string) =>
  withQuery(`${basePath}/invoices`, { tab: "b2b", q: orgName });

/** Every payout to the organisation, in any status, on the Payouts page. */
export const orgPayoutsListHref = (basePath: string, orgId: string) =>
  withQuery(`${basePath}/money/payouts`, {
    tab: "organisations",
    org: orgId,
    status: "all",
  });

/** Every audited action taken on the organisation. */
export const orgAuditHref = (basePath: string, orgId: string) =>
  withQuery(`${basePath}/money/audit`, { targetId: orgId });
