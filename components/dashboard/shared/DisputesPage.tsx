"use client";

import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import {
  DayFilter,
  Figures,
  ListTools,
  plural,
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
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  DISPUTE_STATE_BADGE,
  DISPUTE_STATES,
  DISPUTE_VIEWS,
  disputeDeadline,
  disputeStateBadge,
  OPEN_DISPUTES_VIEW,
} from "@/lib/backoffice/dispute-states";
import { disputeReceiptText } from "@/lib/backoffice/dispute-receipt";
import type { ListDateRange } from "@/lib/backoffice/list-date-range";
import {
  disputeListPageSchema,
  type DisputeListItem,
} from "@/lib/backoffice/money-list-schemas";
import { formatPerson } from "@/lib/backoffice/person";
import { disputeReasonText } from "@/lib/labels/money-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const DISPUTES_ENDPOINT = "/api/admin/disputes";
const ALL = "all";
const FILTER_KEYS = ["state"] as const;

/** The URL's `state`: absent is the open set the Disputes badge counts, `all` is every dispute. */
const stateParam = z
  .enum([...DISPUTE_VIEWS, ALL])
  .nullable()
  .transform((value) => value ?? OPEN_DISPUTES_VIEW)
  .catch(OPEN_DISPUTES_VIEW);

const STATE_OPTIONS = [
  { value: OPEN_DISPUTES_VIEW, label: "Open" },
  ...DISPUTE_STATES.map((state) => ({
    value: state,
    label: DISPUTE_STATE_BADGE[state].label,
  })),
  { value: ALL, label: "All disputes" },
];

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next dispute" },
  { keys: "k", does: "Previous dispute" },
  { keys: "Enter", does: "Open the dispute" },
  { keys: "?", does: "Show this list" },
];

/** The list endpoint's filters for what the URL holds; the CSV export sends the same. */
function disputeRequest(
  list: MoneyListParams,
  day: ListDateRange,
): URLSearchParams {
  const state = stateParam.parse(list.filters.state ?? null);
  const params = new URLSearchParams();
  if (state !== ALL) params.set("state", state);
  if (list.q) params.set("search", list.q);
  if (day.from) params.set("from", day.from);
  if (day.to) params.set("to", day.to);
  return params;
}

/** Why they went to their bank, who answers it here, and what we have sent. */
function DisputeFacts({
  dispute,
  viewerId,
}: Readonly<{ dispute: DisputeListItem; viewerId: string }>) {
  const { assignedTo } = dispute;
  let owner = "nobody has it";
  if (assignedTo) owner = `with ${assignedTo.name ?? "a colleague"}`;
  if (assignedTo?.id === viewerId) owner = "with you";
  return (
    <>
      <span className="block">
        {dispute.receipt && `${disputeReceiptText(dispute.receipt)} · `}
        {disputeReasonText(dispute.reason)} · {owner} · opened{" "}
        <OperatorTime value={dispute.createdAt} kind="date" />
        {dispute.evidenceSubmittedAt && (
          <>
            {" · evidence sent "}
            <OperatorTime value={dispute.evidenceSubmittedAt} kind="date" />
          </>
        )}
      </span>
      <span className="block font-mono text-xs">{dispute.disputeId}</span>
    </>
  );
}

/** The state, or while it waits on us how long is left and until when. */
function DisputeState({
  dispute,
  now,
}: Readonly<{ dispute: DisputeListItem; now: number }>) {
  const deadline = disputeDeadline(dispute, now);
  if (!deadline) return <StatusBadge {...disputeStateBadge(dispute.status)} />;
  return (
    <span className="flex flex-col gap-1 lg:items-end">
      <StatusBadge
        label={`Evidence: ${deadline.text}`}
        tone={deadline.urgent ? "critical" : "warning"}
      />
      <span className="text-xs text-muted-foreground">
        by <OperatorTime value={dispute.dueAt} />
      </span>
    </span>
  );
}

/** Disputes, soonest deadline first; each row opens the dispute's own page. */
export function DisputesPage() {
  const { basePath, can, viewerId } = useBackofficeCapability();
  // Read once per mount, so every row's days left is counted from one instant.
  const [now] = useState(() => Date.now());
  const disputeHref = (dispute: DisputeListItem) =>
    `${basePath}/disputes/${dispute.id}`;
  const disputes = useMoneyList({
    endpoint: DISPUTES_ENDPOINT,
    queryKey: "admin-disputes",
    filterKeys: FILTER_KEYS,
    schema: disputeListPageSchema,
    failure: "Failed to fetch disputes",
    toRequest: disputeRequest,
    rowsOf: (page) => page.disputes,
    totalOf: (page) => page.total,
    rowHref: disputeHref,
  });
  const { list, day } = disputes;
  const state = stateParam.parse(list.filters.state ?? null);
  const filtered =
    state !== OPEN_DISPUTES_VIEW ||
    Boolean(list.q) ||
    Boolean(day.from) ||
    Boolean(day.to);
  const dueThisWeek = disputes.page?.dueThisWeek ?? 0;

  return (
    <>
      <PageHeader
        title="Disputes"
        description="People who asked their bank for the money back, nearest deadline first."
        meta={
          dueThisWeek > 0 && (
            <span className="text-sm font-medium text-foreground">
              {plural(dueThisWeek, "needs", "need")} our evidence within a week
            </span>
          )
        }
      />
      <ListPanel
        filters={
          <ListTools
            filters={
              <FilterBar
                search={{
                  label: "Search disputes",
                  // A viewer who is not sent payer emails cannot search by them.
                  placeholder: can("disputes.manage")
                    ? "Dispute or payment number, or exact email"
                    : "Dispute or payment number",
                  value: list.q,
                  onChange: list.setQ,
                }}
                selects={[
                  {
                    key: "state",
                    label: "State",
                    value: state,
                    options: STATE_OPTIONS,
                    onChange: (value) =>
                      list.setFilter(
                        "state",
                        value === OPEN_DISPUTES_VIEW ? null : value,
                      ),
                  },
                ]}
                canClear={filtered}
                onClear={disputes.clear}
              >
                <DayFilter
                  day={day}
                  onChange={(filters) => list.setParams({ filters })}
                />
              </FilterBar>
            }
            download={
              <ExportCsvButton
                endpoint={DISPUTES_ENDPOINT}
                filters={disputes.filterParams}
              />
            }
          />
        }
        loading={disputes.isLoading}
        failed={disputes.isError}
        onRetry={() => void disputes.refetch()}
        errorTitle="Disputes could not be loaded"
        isEmpty={disputes.rows.length === 0}
        empty={
          filtered ? (
            <NoResults onClear={disputes.clear} />
          ) : (
            <EmptyState
              title="No open disputes"
              description="When a bank opens one, it shows here with its deadline."
            />
          )
        }
        pagination={{
          page: list.page,
          pageSize: MONEY_PAGE_SIZE,
          total: disputes.total,
          onPageChange: list.setPage,
        }}
      >
        {disputes.rows.map((dispute) => (
          <ListRow
            roomy
            key={dispute.id}
            href={disputeHref(dispute)}
            current={dispute.id === disputes.currentRowId}
            title={
              dispute.receipt
                ? (dispute.receipt.organization?.name ?? "A payment we hold")
                : formatPerson(dispute.payment?.buyer).primary
            }
            detail={<DisputeFacts dispute={dispute} viewerId={viewerId} />}
            meta={
              <Figures
                wide
                amount={formatCurrencyAmountDroppingZeroFraction(
                  dispute.amountPaise,
                  dispute.currency,
                )}
              >
                <DisputeState dispute={dispute} now={now} />
              </Figures>
            }
          />
        ))}
      </ListPanel>
      <ShortcutsSheet
        open={disputes.helpOpen}
        onOpenChange={disputes.setHelpOpen}
        shortcuts={SHORTCUTS}
      />
    </>
  );
}
