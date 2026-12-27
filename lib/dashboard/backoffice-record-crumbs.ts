import { backofficeNavItemName } from "@/lib/dashboard/backoffice-nav";

/** The sidebar page each kind of record is listed on, by its nav path. */
export const RECORD_LIST_PATHS = {
  payment: "money/payments",
  dispute: "money/disputes",
  payout: "money/payouts",
  supportCase: "support",
  user: "users",
  organization: "organizations",
  booking: "appointments",
  report: "moderation",
  product: "moderation",
  verification: "verification",
  blogSubmission: "blog-submissions",
} as const;

export type RecordKind = keyof typeof RECORD_LIST_PATHS;

export interface RecordCrumb {
  label: string;
  href?: string;
}

/** The first crumb of a detail page: its list, named as the sidebar names it. */
export function recordListCrumb(
  record: RecordKind,
  basePath: string,
  /** The list as the operator left it, when the page knows its filters. */
  listHref?: string,
): RecordCrumb {
  const path = RECORD_LIST_PATHS[record];
  return {
    label: backofficeNavItemName(path) ?? "",
    href: listHref ?? `${basePath}/${path}`,
  };
}

/** A detail page's breadcrumb: its list, then what identifies the record. */
export function recordCrumbs(
  record: RecordKind,
  basePath: string,
  identifier: string,
  listHref?: string,
): RecordCrumb[] {
  return [recordListCrumb(record, basePath, listHref), { label: identifier }];
}
