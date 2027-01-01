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

const WHERE: Record<PaymentViewScreen, string> = {
  person: "On the person’s page",
  search: "In the payments list",
  payment: "On one payment’s page",
  trace: "In the money trace",
  case: "In the support case",
};
const whereLine = (screen: string): string =>
  Object.entries(WHERE).find(([key]) => key === screen)?.[1] ?? screen;

function toRequest({ q, filters }: MoneyListParams): URLSearchParams {
  const params = new URLSearchParams();
  if (q) params.set("customer", q);
  if (filters.actorUserId) params.set("actorUserId", filters.actorUserId);
  return params;
}

/** Who of our staff opened a customer's payments, whose and for which case, newest first. Administrators only. */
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
        description="Each time someone on the team opened a customer’s payments, newest first. Kept for one year."
      />
      <ActivityLogTabs current="opened" />
      <ListPanel
        filters={
          <FilterBar
            search={{
              label: "Search by customer",
              placeholder: "The customer’s whole email or number",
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
              title="Nobody has opened a customer’s payments yet"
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
            title={`${formatPerson(row.staff).primary} opened the payments of ${formatPerson(row.customer).primary}`}
            detail={
              <>
                {whereLine(row.screen)}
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
