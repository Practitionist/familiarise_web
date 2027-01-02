"use client";

import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import type { OpsLogOperator } from "@/lib/backoffice/ops-log-types";
import type { PaymentViewScreen } from "@/lib/backoffice/payment-views";
import {
  paymentViewPageSchema,
  type PaymentViewRow,
} from "@/lib/backoffice/payment-views-schema";
import { formatPerson } from "@/lib/backoffice/person";

import { ActivityLogTabs } from "./ActivityLogTabs";
import { When } from "./money-parts";
import {
  MONEY_PAGE_SIZE,
  useMoneyList,
  type MoneyListParams,
} from "./useMoneyList";

const ALL = "all";
const FILTER_KEYS = ["actorUserId"] as const;

/** What each screen shows of the person, and where. */
const SCREENS: Record<PaymentViewScreen, { what: string; where: string }> = {
  person: { what: "the payments", where: "On the person’s page" },
  search: { what: "the payments", where: "In the payments list" },
  payment: { what: "the payments", where: "On one payment’s page" },
  trace: { what: "the payments", where: "In the money trace" },
  case: { what: "the payments", where: "In the support case" },
  dispute: { what: "a payment dispute", where: "On the dispute’s page" },
  expert: { what: "the earnings", where: "On the person’s page" },
  earnings: { what: "the earnings", where: "In the earnings list" },
  payouts: { what: "the payouts", where: "In the payouts list" },
  payout: { what: "a payout", where: "On the payout’s page" },
};
const screenWords = (screen: string) =>
  Object.entries(SCREENS).find(([key]) => key === screen)?.[1] ?? {
    what: "the payments",
    where: screen,
  };

function toRequest({ q, filters }: MoneyListParams): URLSearchParams {
  const params = new URLSearchParams();
  if (q) params.set("customer", q);
  if (filters.actorUserId) params.set("actorUserId", filters.actorUserId);
  return params;
}

/** Who of our staff opened one person's payments or earnings, whose and for which case, newest first. Administrators only. */
export function PaymentViewsTab({
  operators,
}: Readonly<{ operators: OpsLogOperator[] }>) {
  const { basePath } = useBackofficeCapability();
  const personHref = (row: PaymentViewRow) =>
    `${basePath}/users/${encodeURIComponent(row.customer.id)}`;
  const views = useMoneyList({
    endpoint: "/api/admin/payment-views",
    queryKey: "payment-views",
    filterKeys: FILTER_KEYS,
    schema: paymentViewPageSchema,
    failure: "This list could not be loaded",
    toRequest,
    rowsOf: (page) => page.views,
    totalOf: (page) => page.total,
    rowHref: personHref,
  });
  const { list } = views;
  const filtered = views.filterParams.size > 0;
  return (
    <>
      <PageHeader
        title="Activity log"
        description="Each time someone on the team opened one person’s payments or an expert’s earnings, newest first. Kept for one year."
      />
      <ActivityLogTabs current="opened" />
      <ListPanel
        filters={
          <FilterBar
            search={{
              label: "Search by person",
              placeholder: "The person’s whole email or number",
              value: list.q,
              onChange: list.setQ,
            }}
            selects={[
              {
                key: "actorUserId",
                label: "By",
                value: list.filters.actorUserId ?? ALL,
                options: [
                  { value: ALL, label: "By anyone" },
                  ...operators.map((o) => ({
                    value: o.id,
                    label: o.name ?? o.id,
                  })),
                ],
                onChange: (value) =>
                  list.setFilter("actorUserId", value === ALL ? null : value),
              },
            ]}
            canClear={filtered}
            onClear={views.clear}
          />
        }
        loading={views.isLoading}
        failed={views.isError}
        onRetry={() => void views.refetch()}
        errorTitle="This list could not be loaded"
        isEmpty={views.rows.length === 0}
        empty={
          filtered ? (
            <NoResults onClear={views.clear} />
          ) : (
            <EmptyState
              title="Nobody has opened anyone’s payments or earnings yet"
              description="Each time someone on the team does, it shows here."
            />
          )
        }
        pagination={{
          page: list.page,
          pageSize: MONEY_PAGE_SIZE,
          total: views.total,
          onPageChange: list.setPage,
        }}
      >
        {views.rows.map((row) => (
          <ListRow
            roomy
            key={row.id}
            href={personHref(row)}
            current={row.id === views.currentRowId}
            lead={<When at={row.viewedAt} />}
            title={`${formatPerson(row.staff).primary} opened ${screenWords(row.screen).what} of ${formatPerson(row.customer).primary}`}
            detail={
              <>
                {screenWords(row.screen).where}
                {row.supportCase && (
                  <>
                    {" · "}
                    <Link
                      href={`${basePath}/support/${row.supportCase.key}`}
                      className="relative z-10 underline underline-offset-4"
                    >
                      {row.supportCase.reference
                        ? `Case ${row.supportCase.reference}`
                        : "Open the case"}
                    </Link>
                  </>
                )}
              </>
            }
          />
        ))}
      </ListPanel>
    </>
  );
}
