/** What a screen that shows a customer's payments sends with its reads, so one open of it is logged once. Client-safe. */

/** One open of one screen: every refetch by it carries the same id. */
export const VIEW_ID_HEADER = "x-view-id";
/** The support case the operator came from. */
export const VIEW_CASE_HEADER = "x-view-case";
/** The same case in a page's address. */
export const VIEW_CASE_PARAM = "case";

export interface PaymentViewRequest {
  viewId: string;
  caseId: string | null;
}

export const paymentViewHeaders = ({
  viewId,
  caseId,
}: PaymentViewRequest): Record<string, string> => ({
  [VIEW_ID_HEADER]: viewId,
  ...(caseId && { [VIEW_CASE_HEADER]: caseId }),
});

/** A record's address with the case it is opened for. */
export function forCase(href: string, caseId: string | null): string {
  if (!caseId) return href;
  const [path, query] = href.split("?");
  const params = new URLSearchParams(query);
  params.set(VIEW_CASE_PARAM, caseId);
  return `${path}?${params}`;
}
