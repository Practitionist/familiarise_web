"use client";

import { RefundStatus } from "@prisma/client";
import { formatDistanceToNow } from "date-fns";
import Link from "next/link";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import {
  DayFilter,
  Figures,
  ListTools,
  When,
} from "@/components/dashboard/backoffice/money/money-parts";
import {
  MONEY_PAGE_SIZE,
  useMoneyList,
  type MoneyListParams,
} from "@/components/dashboard/backoffice/money/useMoneyList";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ListDateRange } from "@/lib/backoffice/list-date-range";
import {
  refundListPageSchema,
  type RefundListItem,
} from "@/lib/backoffice/money-list-schemas";
import { REFUND_WORDS } from "@/lib/backoffice/money-words";
import { formatPerson } from "@/lib/backoffice/person";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const REFUNDS_ENDPOINT = "/api/admin/refunds";
/** The refund dialog refreshes this key once a refund goes through. */
export const REFUNDS_QUERY_KEY = "admin-refunds";
const ALL = "all";
const FILTER_KEYS = ["status"] as const;

const statusParam = z.nativeEnum(RefundStatus).nullable().catch(null);

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next refund" },
  { keys: "k", does: "Previous refund" },
  { keys: "Enter", does: "Open the payment" },
  { keys: "?", does: "Show this list" },
];

/** The list endpoint's filters for what the URL holds; the CSV export sends the same. */
function refundRequest(
  list: MoneyListParams,
  day: ListDateRange,
): URLSearchParams {
  const status = statusParam.parse(list.filters.status ?? null);
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (list.q) params.set("search", list.q);
  if (day.from) params.set("from", day.from);
  if (day.to) params.set("to", day.to);
  return params;
}

/** What it was for, why it went back, who started it and the case it came from. */
function RefundFacts({
  refund,
  basePath,
  canOpenCases,
}: Readonly<{
  refund: RefundListItem;
  basePath: string;
  canOpenCases: boolean;
}>) {
  const booking = refund.payment?.booking;
  const { supportCase, requestedBy, status } = refund;
  return (
    <>
      <span className="block">
        {booking
          ? `${SESSION_TYPE_LABEL[booking.type]}: ${booking.title}`
          : "No booking"}
        {" · started by "}
        {requestedBy ? formatPerson(requestedBy).primary : "the system"}
        {status === "PENDING" &&
          ` · waiting ${formatDistanceToNow(new Date(refund.createdAt))}`}
        {supportCase && canOpenCases && (
          <>
            {" · "}
            <Link
              href={`${basePath}/support/c_${supportCase.id}`}
              className="relative z-10 font-medium text-foreground underline underline-offset-4"
            >
              {supportCase.referenceNumber
                ? `case ${supportCase.referenceNumber}`
                : "open the case"}
            </Link>
          </>
        )}
      </span>
      {refund.reason && <span className="block">{refund.reason}</span>}
      <span className="block font-mono text-xs">{refund.refundId}</span>
    </>
  );
}

/** Every refund, newest first; a row opens the payment it came from. */
export function RefundsList() {
  const { basePath, can } = useBackofficeCapability();
  const canOpenCases = can("tickets.manage");
  const paymentHref = (refund: RefundListItem) =>
    refund.payment ? `${basePath}/payments/${refund.payment.id}` : undefined;
  const refunds = useMoneyList({
    endpoint: REFUNDS_ENDPOINT,
    queryKey: REFUNDS_QUERY_KEY,
    filterKeys: FILTER_KEYS,
    schema: refundListPageSchema,
    failure: "Failed to fetch refunds",
    toRequest: refundRequest,
    rowsOf: (page) => page.refunds,
    totalOf: (page) => page.total,
    rowHref: paymentHref,
  });
  const { list, day } = refunds;
  const filtered = refunds.filterParams.size > 0;
  const stats = refunds.page?.stats;
  const counted: Partial<Record<RefundStatus, number>> = {
    PENDING: stats?.pendingCount,
    FAILED: stats?.failedCount,
  };
  const options = [
    { value: ALL, label: "All refunds" },
    ...Object.values(RefundStatus).map((status) => {
      const count = counted[status];
      return {
        value: status,
        label: count
          ? `${REFUND_WORDS[status].label} (${count})`
          : REFUND_WORDS[status].label,
      };
    }),
  ];

  return (
    <>
      <ListPanel
        title="All refunds"
        filters={
          <ListTools
            filters={
              <FilterBar
                search={{
                  label: "Search refunds",
                  placeholder:
                    "Refund, payment or order number, or exact email",
                  value: list.q,
                  onChange: list.setQ,
                }}
                selects={[
                  {
                    key: "status",
                    label: "Status",
                    value:
                      statusParam.parse(list.filters.status ?? null) ?? ALL,
                    options,
                    onChange: (value) =>
                      list.setFilter("status", value === ALL ? null : value),
                  },
                ]}
                canClear={filtered}
                onClear={refunds.clear}
              >
                <DayFilter
                  day={day}
                  onChange={(filters) => list.setParams({ filters })}
                />
              </FilterBar>
            }
            download={
              <ExportCsvButton
                endpoint={REFUNDS_ENDPOINT}
                filters={refunds.filterParams}
              />
            }
          />
        }
        loading={refunds.isLoading}
        failed={refunds.isError}
        onRetry={() => void refunds.refetch()}
        errorTitle="Refunds could not be loaded"
        isEmpty={refunds.rows.length === 0}
        empty={
          filtered ? (
            <NoResults onClear={refunds.clear} />
          ) : (
            <EmptyState
              title="No refunds yet"
              description="Refunds show here as they go out."
            />
          )
        }
        pagination={{
          page: list.page,
          pageSize: MONEY_PAGE_SIZE,
          total: refunds.total,
          onPageChange: list.setPage,
        }}
      >
        {refunds.rows.map((refund) => (
          <ListRow
            roomy
            key={refund.id}
            href={paymentHref(refund)}
            current={refund.id === refunds.currentRowId}
            lead={<When at={refund.createdAt} />}
            title={formatPerson(refund.payment?.buyer).primary}
            detail={
              <RefundFacts
                refund={refund}
                basePath={basePath}
                canOpenCases={canOpenCases}
              />
            }
            meta={
              <Figures
                amount={formatCurrencyAmountDroppingZeroFraction(
                  refund.amountPaise,
                  refund.currency,
                )}
              >
                <StatusBadge {...REFUND_WORDS[refund.status]} />
              </Figures>
            }
          />
        ))}
      </ListPanel>
      <ShortcutsSheet
        open={refunds.helpOpen}
        onOpenChange={refunds.setHelpOpen}
        shortcuts={SHORTCUTS}
      />
    </>
  );
}
