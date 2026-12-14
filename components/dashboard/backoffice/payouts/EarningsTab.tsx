"use client";

import { EarningStatus } from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { BookingCell } from "@/components/dashboard/backoffice/BookingCell";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import {
  RecordPicker,
  type PickedRecord,
} from "@/components/dashboard/backoffice/RecordPicker";
import { ReasonDialog } from "@/components/dashboard/backoffice/money/ReasonDialog";
import { useOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { useListParams, type ListParams } from "@/hooks/useListParams";
import {
  earningListPageSchema,
  readListBody,
  type EarningListItem,
  type PersonRef,
} from "@/lib/backoffice/money-list-schemas";
import { earningStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTimeStack } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

type EarningRow = EarningListItem;

const PAGE_SIZE = 20;
const ALL = "all";
// Held earnings are the ones waiting on an operator, so the tab opens on them.
const DEFAULT_STATUS: EarningStatus = "HELD";
/** `expert` is the picked person's user id; `expertProfileId` is what a link from a payment carries. */
const FILTER_KEYS = ["status", "expert", "expertProfileId"] as const;
type EarningParams = ListParams<(typeof FILTER_KEYS)[number]>;

const STATUSES: EarningStatus[] = [
  "HELD",
  "PENDING",
  "PENDING_TRUST",
  "READY",
  "BATCHED",
  "PAID",
  "REFUNDED",
];
const STATUS_OPTIONS = [
  ...STATUSES.map((status) => ({
    value: status,
    label: earningStatusBadge(status).label,
  })),
  { value: ALL, label: "Every status" },
];
const QUERY_KEY = ["money-earnings"] as const;

const statusParam = z.nativeEnum(EarningStatus).nullable().catch(null);

/** The status the URL names: none is the default view, `all` every status. */
function statusOf(raw: string | null): EarningStatus | typeof ALL {
  if (raw === ALL) return ALL;
  return statusParam.parse(raw) ?? DEFAULT_STATUS;
}

function actionFor(status: string): "hold" | "release" | null {
  if (status === "HELD") return "release";
  if (status === "PENDING" || status === "READY") return "hold";
  return null;
}

/** The list endpoint's filters for what the URL holds. */
function earningRequest(list: EarningParams): URLSearchParams {
  const status = statusOf(list.filters.status);
  const params = new URLSearchParams();
  if (status !== ALL) params.set("status", status);
  if (list.filters.expert) params.set("expertUserId", list.filters.expert);
  else if (list.filters.expertProfileId) {
    params.set("expertProfileId", list.filters.expertProfileId);
  }
  if (list.q) params.set("paymentId", list.q);
  return params;
}

async function fetchEarnings(filterQuery: string, page: number) {
  const params = new URLSearchParams(filterQuery);
  params.set("limit", String(PAGE_SIZE));
  params.set("offset", String((page - 1) * PAGE_SIZE));
  const res = await fetch(`/api/admin/earnings?${params}`);
  return readListBody(res, earningListPageSchema, "Failed to load earnings");
}

/** What the picker shows for the expert the list is filtered to, as the list's own answer names them. */
function pickedExpert(
  filtered: boolean,
  expert: PersonRef | null | undefined,
): PickedRecord | null {
  if (!filtered) return null;
  if (expert === undefined) return { title: "Loading…" };
  if (expert === null) return { title: "No expert found" };
  return {
    title: expert.name ?? expert.email ?? "Expert",
    detail: expert.name ? expert.email : null,
  };
}

const earningColumns = (basePath: string): ResponsiveColumn<EarningRow>[] => [
  {
    key: "expert",
    header: "Expert",
    primary: true,
    className: "max-w-[12rem]",
    cell: (r) => (
      <PersonCell
        person={{
          id: r.expertProfile.userId,
          name: r.expertProfile.user.name,
          email: r.expertProfile.user.email,
        }}
      />
    ),
  },
  {
    key: "buyer",
    header: "Buyer",
    className: "max-w-[12rem]",
    cell: (r) => <PersonCell person={r.payment?.buyer} />,
  },
  {
    key: "booking",
    header: "Booking",
    className: "max-w-[14rem]",
    cell: (r) => (
      <div className="min-w-0 space-y-1">
        <BookingCell booking={r.payment?.booking} basePath={basePath} />
        <CopyId value={r.paymentId} label="payment record id" />
      </div>
    ),
  },
  {
    // The share over its status, so the hold date and the action stay in view.
    key: "share",
    header: "Share",
    className: "whitespace-nowrap",
    cell: (r) => (
      <div className="flex flex-col items-start gap-1">
        <span>{formatCurrencyAmount(r.expertSharePaise, "INR")}</span>
        <StatusBadge {...earningStatusBadge(r.status)} size="sm" />
      </div>
    ),
  },
  {
    key: "hold",
    header: "Hold until",
    cell: (r) => <OperatorTimeStack value={r.holdUntilAt} fallback="Not set" />,
  },
];

type Acting = { row: EarningRow; kind: "hold" | "release" };

/** Row actions built outside render, so the table never remounts them. */
function earningActions(onAct: (acting: Acting) => void) {
  return function EarningAction(r: EarningRow) {
    const kind = actionFor(r.status);
    return kind ? (
      <Button
        size="sm"
        variant="outline"
        onClick={() => onAct({ row: r, kind })}
      >
        {kind === "hold" ? "Hold" : "Release"}
      </Button>
    ) : null;
  };
}

/**
 * Expert earnings by status, expert and payment, with a hold or release on one
 * row with a reason. Release answers Ready only when the hold has matured and
 * nothing is open on the payment.
 */
export function EarningsTab() {
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const { basePath } = useBackofficeCapability();
  const columns = useMemo(() => earningColumns(basePath), [basePath]);
  const [acting, setActing] = useState<Acting | null>(null);
  const rowActions = useMemo(() => earningActions(setActing), []);

  const status = statusOf(list.filters.status);
  const expertFiltered = Boolean(
    list.filters.expert || list.filters.expertProfileId,
  );
  const filterQuery = earningRequest(list).toString();
  const { data, isPending, isError, isPlaceholderData, refetch } = useQuery({
    queryKey: [...QUERY_KEY, filterQuery, list.page],
    queryFn: () => fetchEarnings(filterQuery, list.page),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  const action = useOpsDoor({
    success: acting?.kind === "hold" ? "Earning held" : "Earning released",
    invalidate: [QUERY_KEY],
    onDone: () => setActing(null),
  });
  const filtered =
    status !== DEFAULT_STATUS || expertFiltered || Boolean(list.q);
  const setExpert = (userId: string | null) =>
    list.setParams({ filters: { expert: userId, expertProfileId: null } });

  return (
    <div className="space-y-4">
      <ResponsiveTable<EarningRow>
        toolbar={
          <FilterBar
            search={{
              label: "Search earnings by payment",
              placeholder: "Payment id or order id",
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
                    value === DEFAULT_STATUS ? null : value,
                  ),
              },
            ]}
            canClear={filtered}
            onClear={list.clear}
          >
            <RecordPicker
              kind="person"
              label="Expert"
              placeholder="Expert name or email"
              picked={pickedExpert(
                expertFiltered,
                isPlaceholderData ? undefined : data?.expert,
              )}
              onPick={(record) => setExpert(record.id)}
              onClear={() => setExpert(null)}
            />
          </FilterBar>
        }
        columns={columns}
        rows={data?.earnings ?? []}
        getRowId={(r) => r.id}
        rowActions={rowActions}
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        empty={
          filtered ? (
            <NoResults onClear={list.clear} />
          ) : (
            <EmptyState title="No held earnings" />
          )
        }
      />
      {(data?.pagination.total ?? 0) > 0 && (
        <TablePagination
          page={list.page}
          pageSize={PAGE_SIZE}
          total={data?.pagination.total ?? 0}
          onPageChange={list.setPage}
        />
      )}
      <ReasonDialog
        open={acting !== null}
        onOpenChange={(o) => !o && setActing(null)}
        title={
          acting?.kind === "hold" ? "Hold this earning" : "Release this earning"
        }
        description={
          acting?.kind === "hold"
            ? "A held earning is skipped by the release job and every payout until it is released."
            : "It goes back to Ready if its hold period is over, otherwise to Pending."
        }
        confirmLabel={acting?.kind === "hold" ? "Hold" : "Release"}
        pending={action.isPending}
        onConfirm={(reason) =>
          acting &&
          action.mutate({
            url: `/api/admin/earnings/${acting.row.id}/${acting.kind}`,
            body: { reason },
          })
        }
      />
    </div>
  );
}
