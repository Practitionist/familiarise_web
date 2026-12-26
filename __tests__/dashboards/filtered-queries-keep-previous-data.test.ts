/**
 * @vitest-environment node
 */

/**
 * A filter that feeds a react-query key must keep the previous result.
 *
 * When a tab, status filter or page number is part of a `queryKey`, each value
 * is a separate query. Without `placeholderData: keepPreviousData`, switching
 * to a value that isn't cached drops `data` to undefined and `isLoading` back
 * to true — so the surface re-renders its loading branch even though perfectly
 * good rows were on screen a moment ago.
 *
 * Where that loading branch is an early return above the whole page, a tab
 * click blanks the header, the stat cards and the tab bar itself.
 *
 * The check is deliberately shallow — it reads source text rather than
 * rendering — because the failure is structural and a full render harness for
 * every dashboard would cost far more than it catches.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

/**
 * Surfaces whose query key contains a user-toggleable filter. Every one of
 * these can change key without unmounting, which is exactly the case
 * keepPreviousData exists for.
 */
const FILTER_DRIVEN_QUERIES = [
  // The filtered query moved into the Summary panel when Analytics folded onto
  // this route as a tab (ADR 19); `page.tsx` is now a server wrapper.
  "app/dashboard/expert/[expertId]/(features)/earnings/EarningsSummaryPanel.tsx",
  "app/dashboard/organization/[orgId]/payouts/PayoutRunsPanel.tsx",
  "app/dashboard/organization/[orgId]/payouts/OrgEarningsPanel.tsx",
  // The Earnings and Organisations tabs of Payouts; its Payouts tab reads through useMoneyList.
  "components/dashboard/backoffice/payouts/EarningsTab.tsx",
  "components/dashboard/backoffice/payouts/OrgPayoutsTab.tsx",
  "app/dashboard/organization/[orgId]/billing/InvoicesPanel.tsx",
  "app/dashboard/organization/[orgId]/billing/TopUpsPanel.tsx",
  "app/dashboard/organization/[orgId]/billing/WalletTab.tsx",
  "app/dashboard/organization/[orgId]/reimbursements/MemberSpendPanel.tsx",
  "components/dashboard/backoffice/appointments/useAppointmentsList.ts",
  // Already correct before this sweep — kept so they cannot regress.
  // The Payments, Mentorships, Refunds and Disputes lists share this hook.
  "components/dashboard/backoffice/money/useMoneyList.ts",
  "components/dashboard/shared/FeedbackPage.tsx",
  "components/dashboard/backoffice/support/useInboxList.ts",
];

describe("filter-driven dashboard queries keep the previous page on screen", () => {
  it.each(FILTER_DRIVEN_QUERIES)("%s uses keepPreviousData", (rel) => {
    const src = read(rel);
    expect(src).toContain("placeholderData: keepPreviousData");
    // Imported, not just referenced — a bare identifier would be a runtime crash.
    expect(src).toMatch(
      /import \{[^}]*keepPreviousData[^}]*\} from "@tanstack\/react-query"/,
    );
  });

  it("the operator appointments table is not driven by isFetching", () => {
    // A loading state tied to isFetching blanked the table on every background
    // refetch, which keepPreviousData alone would not have fixed: the rows were
    // present and the component threw them away anyway.
    const src = read(
      "components/dashboard/shared/OperatorAppointmentsClient.tsx",
    );
    expect(src).not.toContain("isFetching");
    expect(src).toContain("isLoading={isPending && !data}");
  });

  it("the earnings page no longer blanks the page while a tab loads", () => {
    // The early return is still correct for a genuine cold start, but with
    // keepPreviousData `data` is populated on a tab switch, so `!data` is false
    // and the page keeps its header, stat cards and tabs.
    const src = read(
      "app/dashboard/expert/[expertId]/(features)/earnings/EarningsSummaryPanel.tsx",
    );
    expect(src).toContain("isPlaceholderData");
    expect(src).toMatch(/isLoading && !data/);
  });
});
