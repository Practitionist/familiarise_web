"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import {
  DayFilter,
  Figures,
  ListTools,
  rupees,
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
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { usePaymentView } from "@/hooks/usePaymentView";
import type { ListDateRange } from "@/lib/backoffice/list-date-range";
import {
  payoutListPageSchema,
  readListBody,
  type PayoutListItem,
} from "@/lib/backoffice/money-list-schemas";
import {
  DEFAULT_PAYOUT_GROUP,
  PAYOUT_STATUS_GROUPS,
  type PayoutStatusGroup,
} from "@/lib/backoffice/payout-status-groups";
import {
  forCase,
  paymentViewHeaders,
} from "@/lib/backoffice/payment-view-request";
import { holdGatesLine, payoutPlace } from "@/lib/backoffice/payout-words";
import { OperatorTime } from "@/lib/time/operator-time";

import { SettlePayoutDialog } from "./SettlePayoutDialog";

const PAYOUTS_ENDPOINT = "/api/admin/payouts";
export const PAYOUTS_QUERY_KEY = "operator-payouts";
const ALL = "all";
const INSTANT = "instant";
const FILTER_KEYS = ["status", "kind"] as const;

const groupParam = z.enum(PAYOUT_STATUS_GROUPS).nullable().catch(null);

const GROUP_WORDS: Record<PayoutStatusGroup, string> = {
  awaiting: "Waiting for approval",
  scheduled: "Approved, not sent",
  "in-flight": "Being sent",
  failed: "Failed or came back",
  paid: "Paid",
};
const STATUS_OPTIONS = [
  ...PAYOUT_STATUS_GROUPS.map((group) => ({
    value: group,
    label: GROUP_WORDS[group],
  })),
  { value: ALL, label: "All payouts" },
];
const KIND_OPTIONS = [
  { value: ALL, label: "Any kind" },
  { value: INSTANT, label: "Asked for early" },
];

/** The status the URL names: none is the default view, `all` every status. */
function statusOf(raw: string | null): PayoutStatusGroup | typeof ALL {
  if (raw === ALL) return ALL;
  return groupParam.parse(raw) ?? DEFAULT_PAYOUT_GROUP;
}

/** The list endpoint's filters for what the URL holds; the CSV export sends the same. */
function payoutRequest(
  list: MoneyListParams,
  day: ListDateRange,
): URLSearchParams {
  const status = statusOf(list.filters.status ?? null);
  const params = new URLSearchParams();
  if (status !== ALL) params.set("group", status);
  if (list.filters.kind === INSTANT) params.set("kind", "INSTANT");
  if (list.q) params.set("search", list.q);
  if (day.from) params.set("from", day.from);
  if (day.to) params.set("to", day.to);
  return params;
}

/** The endpoint pages by offset. */
const payoutPaging = (page: number): Record<string, string> => ({
  limit: String(MONEY_PAGE_SIZE),
  offset: String((page - 1) * MONEY_PAGE_SIZE),
});

const DAY_MS = 24 * 60 * 60 * 1000;
// Inside five days of the legal pay-by date the row says so in colour.
const PAY_BY_URGENT_DAYS = 5;

/** The date the law sets for paying a small business; null once the payout is over. */
export function PayBy({
  payout,
}: Readonly<{ payout: { status: string; mustPayByAt: string | null } }>) {
  const { status, mustPayByAt } = payout;
  if (!mustPayByAt || !["PENDING", "APPROVED", "PROCESSING"].includes(status))
    return null;
  const daysLeft = (new Date(mustPayByAt).getTime() - Date.now()) / DAY_MS;
  const words = (
    <>
      {daysLeft < 0 ? "Was due " : "Pay by "}
      <OperatorTime value={mustPayByAt} kind="date" />
    </>
  );
  if (daysLeft >= PAY_BY_URGENT_DAYS)
    return <span className="text-xs text-muted-foreground">{words}</span>;
  return (
    <span
      className={
        daysLeft < 0
          ? "text-xs font-semibold text-rose-700"
          : "text-xs font-semibold text-amber-800"
      }
    >
      {words}
    </span>
  );
}

/** What matters about the payout now: why it waits, when it moved, or what went wrong. */
function detailOf(payout: PayoutListItem) {
  const paused = payout.expertPausedAt ? " · Payouts to them are paused" : "";
  switch (payout.status) {
    case "PENDING":
      return holdGatesLine(payout.holdGates) + paused;
    case "APPROVED":
      return (
        <>
          Approved <OperatorTime value={payout.approvedAt} />
          {paused}
        </>
      );
    case "COMPLETED":
      return (
        <>
          Paid <OperatorTime value={payout.processedAt} />
          {payout.gatewayUtr && ` · bank reference ${payout.gatewayUtr}`}
        </>
      );
    case "PROCESSING":
      return (
        <>
          Started{" "}
          <OperatorTime value={payout.sendStartedAt ?? payout.approvedAt} />
        </>
      );
    default:
      return payout.failureReason ?? "No reason was recorded";
  }
}

async function fetchStuck() {
  const res = await fetch(`${PAYOUTS_ENDPOINT}?needsReconciliation=1&limit=50`);
  return readListBody(
    res,
    payoutListPageSchema,
    "The payouts with no clear answer could not be loaded.",
  );
}

/** Payouts that may have been sent and that only a person can settle; nothing is shown while there are none. */
function StuckPayouts() {
  const { can } = useBackofficeCapability();
  const canManage = can("payouts.manage");
  const [settling, setSettling] = useState<PayoutListItem | null>(null);
  const stuck = useQuery({
    queryKey: [PAYOUTS_QUERY_KEY, "stuck"],
    queryFn: fetchStuck,
    staleTime: 30_000,
  });
  if (stuck.isError && !stuck.data)
    return (
      <Panel title="No clear answer from the bank">
        <ErrorState
          title="These payouts could not be loaded"
          onRetry={() => void stuck.refetch()}
        />
      </Panel>
    );
  const rows = stuck.data?.payouts ?? [];
  if (rows.length === 0 && !settling) return null;
  return (
    <Panel
      title="No clear answer from the bank"
      count={stuck.data?.pagination.total}
    >
      <PanelRows>
        {rows.map((payout) => (
          <ListRow
            roomy
            key={payout.id}
            title={`${payout.expertName}, ${rupees(payout.amountPaise)}`}
            detail={
              <>
                Started{" "}
                <OperatorTime
                  value={payout.sendStartedAt ?? payout.approvedAt}
                />
                , and nobody can say yet if it was paid. Look in Razorpay before
                it is sent again
              </>
            }
            actions={
              canManage ? (
                <Button variant="outline" onClick={() => setSettling(payout)}>
                  Sort it out
                </Button>
              ) : (
                <span className="text-[13px] text-muted-foreground">
                  An admin sorts it out
                </span>
              )
            }
          />
        ))}
      </PanelRows>
      {settling && (
        <SettlePayoutDialog
          rail="expert"
          payout={{
            id: settling.id,
            payee: settling.expertName,
            amountPaise: settling.amountPaise,
            startedAt: settling.sendStartedAt ?? settling.approvedAt,
          }}
          invalidate={[[PAYOUTS_QUERY_KEY]]}
          onClose={() => setSettling(null)}
        />
      )}
    </Panel>
  );
}

/**
 * Payouts to experts by what a person acts on. The list opens on the ones
 * waiting for approval, the set the Payouts badge counts; each row opens the
 * payout, where it is approved or rejected.
 */
export function PayoutsList() {
  const { basePath, can } = useBackofficeCapability();
  const canManage = can("payouts.manage");
  const view = usePaymentView();
  const payoutHref = (payout: PayoutListItem) =>
    forCase(`${basePath}/payouts/${payout.id}`, view.caseId);
  const payouts = useMoneyList({
    endpoint: PAYOUTS_ENDPOINT,
    queryKey: PAYOUTS_QUERY_KEY,
    filterKeys: FILTER_KEYS,
    schema: payoutListPageSchema,
    failure: "Failed to fetch payouts",
    toRequest: payoutRequest,
    toPaging: payoutPaging,
    rowsOf: (page) => page.payouts,
    totalOf: (page) => page.pagination.total,
    rowHref: payoutHref,
    headers: paymentViewHeaders(view),
  });
  const { list, day } = payouts;
  const status = statusOf(list.filters.status ?? null);
  const instantOnly = list.filters.kind === INSTANT;
  const waiting = status === DEFAULT_PAYOUT_GROUP;
  const filtered =
    !waiting || instantOnly || Boolean(list.q || day.from || day.to);
  let title = status === ALL ? "All payouts" : GROUP_WORDS[status];
  if (waiting)
    title = canManage ? "Waiting for your approval" : "Waiting for an admin";

  return (
    <>
      <StuckPayouts />
      <div>
        <ListPanel
          title={title}
          filters={
            <ListTools
              filters={
                <FilterBar
                  search={{
                    label: "Search payouts",
                    placeholder: "Expert, bank reference or payout number",
                    value: list.q,
                    onChange: list.setQ,
                  }}
                  selects={[
                    {
                      key: "status",
                      label: "Status",
                      value: status,
                      options: STATUS_OPTIONS,
                      onChange: (value) =>
                        list.setFilter(
                          "status",
                          value === DEFAULT_PAYOUT_GROUP ? null : value,
                        ),
                    },
                    {
                      key: "kind",
                      label: "Kind",
                      value: instantOnly ? INSTANT : ALL,
                      options: KIND_OPTIONS,
                      onChange: (value) =>
                        list.setFilter(
                          "kind",
                          value === INSTANT ? INSTANT : null,
                        ),
                    },
                  ]}
                  canClear={filtered}
                  onClear={payouts.clear}
                >
                  <DayFilter
                    day={day}
                    onChange={(filters) => list.setParams({ filters })}
                  />
                </FilterBar>
              }
              download={
                <ExportCsvButton
                  endpoint={PAYOUTS_ENDPOINT}
                  filters={payouts.filterParams}
                />
              }
            />
          }
          loading={payouts.isLoading}
          failed={payouts.isError}
          onRetry={() => void payouts.refetch()}
          errorTitle="Payouts could not be loaded"
          isEmpty={payouts.rows.length === 0}
          empty={
            filtered ? (
              <NoResults onClear={payouts.clear} />
            ) : (
              <EmptyState
                title="Nothing to approve"
                description="Payouts that need a person show here, with the reason."
              />
            )
          }
          pagination={{
            page: list.page,
            pageSize: MONEY_PAGE_SIZE,
            total: payouts.total,
            onPageChange: list.setPage,
          }}
        >
          {payouts.rows.map((payout) => (
            <ListRow
              roomy
              key={payout.id}
              href={payoutHref(payout)}
              current={payout.id === payouts.currentRowId}
              title={payout.expertName}
              detail={detailOf(payout)}
              meta={
                <Figures amount={rupees(payout.amountPaise)}>
                  {payout.isInstant && (
                    <StatusBadge label="Asked for early" tone="neutral" />
                  )}
                  {payout.status !== "PENDING" && (
                    <StatusBadge {...payoutPlace(payout)} />
                  )}
                  <PayBy payout={payout} />
                </Figures>
              }
            />
          ))}
        </ListPanel>
        {waiting && payouts.rows.length > 0 && (
          <p className="mt-3 px-1 text-[13px] text-muted-foreground">
            The line under each name says why it didn’t go by itself. Amounts
            are before tax, which is worked out when a payout is sent.
          </p>
        )}
      </div>
    </>
  );
}
