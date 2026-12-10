import { PaymentsPage } from "@/components/dashboard/shared/PaymentsPage";
import { RefundsPage } from "@/components/dashboard/shared/RefundsPage";
import { DisputesPage } from "@/components/dashboard/shared/DisputesPage";
import { PayoutsBoard } from "@/components/dashboard/backoffice/payouts/PayoutsBoard";
import { EarningsTab } from "./EarningsTab";
import { OrgPayoutsTab } from "./OrgPayoutsTab";
import { ApprovalsTab } from "./ApprovalsTab";
import { AuditTab } from "./AuditTab";
import { SupportSpendTab } from "./SupportSpendTab";
import { readOpsLog } from "@/lib/backoffice/ops-log-read";
import { readSupportSpend } from "@/lib/backoffice/support-spend";
import { earningsExpertParam } from "@/lib/backoffice/money-list-schemas";
import { opsLogFiltersFromSearchParams } from "@/schemas/ops-log";

/** One money section's body. Detail links read the tree from the capability context. */
export async function MoneyTabBody({
  tabKey,
  viewer,
  searchParams,
}: Readonly<{
  tabKey: string;
  viewer: { userId: string; role: string };
  searchParams: Record<string, string | string[] | undefined>;
}>) {
  switch (tabKey) {
    // Payments, Refunds and Disputes read their filters from the URL themselves.
    case "payments":
      return <PaymentsPage />;
    case "refunds":
      return <RefundsPage />;
    case "payouts":
      return <PayoutsBoard />;
    case "org-payouts":
      return <OrgPayoutsTab />;
    case "earnings":
      return (
        <EarningsTab
          initialConsultantProfileId={earningsExpertParam.parse(
            searchParams.expertProfileId,
          )}
        />
      );
    case "disputes":
      return <DisputesPage />;
    case "approvals":
      return <ApprovalsTab viewerId={viewer.userId} />;
    case "support-spend":
      return (
        <SupportSpendTab
          initial={await readSupportSpend({ viewer, now: new Date() })}
        />
      );
    case "audit": {
      // #1771 K-9 — RSC-seeded: the first page ships with the HTML.
      const filters = opsLogFiltersFromSearchParams(searchParams);
      return (
        <AuditTab
          // A new filtered link remounts the tab with its own seed.
          key={JSON.stringify(filters)}
          initial={await readOpsLog({ viewer, filters, page: 1 })}
          initialFilters={filters}
        />
      );
    }
    default:
      return null;
  }
}
