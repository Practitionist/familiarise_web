import { PaymentsPage } from "@/components/dashboard/shared/PaymentsPage";
import { RefundsPage } from "@/components/dashboard/shared/RefundsPage";
import { DisputesPage } from "@/components/dashboard/shared/DisputesPage";
import { PayoutsPage } from "@/components/dashboard/backoffice/payouts/PayoutsPage";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { can, type BackofficeCapability } from "@/lib/backoffice/capability";
import type { MoneyTabKey } from "@/lib/backoffice/money-tabs";
import {
  readOpsLog,
  readOpsLogFilterOptions,
} from "@/lib/backoffice/ops-log-read";
import { readAssignableOperators } from "@/lib/support/case-read";
import { opsLogFiltersFromSearchParams } from "@/schemas/ops-log";

import { AuditTab } from "./AuditTab";
import { PaymentViewsTab } from "./PaymentViewsTab";

type SearchParams = Record<string, string | string[] | undefined>;

/** The audit log with its first page, its filter options and, for an admin, the operators to filter by and who opened payments. */
async function AuditLogBody({
  cap,
  viewer,
  searchParams,
}: Readonly<{
  cap: BackofficeCapability;
  viewer: { userId: string; role: string };
  searchParams: SearchParams;
}>) {
  if (searchParams.view === "opened" && can(cap, "compliance.manage")) {
    return <PaymentViewsTab operators={await readAssignableOperators()} />;
  }
  const filters = opsLogFiltersFromSearchParams(searchParams);
  const [initial, options, operators] = await Promise.all([
    readOpsLog({ viewer, filters, page: 1 }),
    readOpsLogFilterOptions(viewer.userId, viewer.role),
    // Staff read only their own rows, so they have no one to filter by.
    viewer.role === "ADMIN" ? readAssignableOperators() : [],
  ]);
  return (
    <AuditTab
      // A new filtered link remounts the page with its own seed.
      key={JSON.stringify(filters)}
      initial={initial}
      initialFilters={filters}
      options={options}
      operators={operators}
    />
  );
}

/** One money section's body. Detail links read the tree from the capability context. */
export function MoneyTabBody({
  tabKey,
  cap,
  viewerId,
  searchParams,
}: Readonly<{
  tabKey: MoneyTabKey;
  cap: BackofficeCapability;
  viewerId: string;
  searchParams: SearchParams;
}>) {
  switch (tabKey) {
    // Payments, Refunds, Disputes and Payouts read their filters from the URL themselves.
    case "payments":
      return <PaymentsPage />;
    case "refunds":
      return <RefundsPage />;
    case "disputes":
      return <DisputesPage />;
    case "payouts":
      return <PayoutsPage livePayoutsEnabled={ENABLE_LIVE_PAYOUTS} />;
    case "audit":
      return (
        <AuditLogBody
          cap={cap}
          viewer={{ userId: viewerId, role: String(cap.role) }}
          searchParams={searchParams}
        />
      );
  }
}
