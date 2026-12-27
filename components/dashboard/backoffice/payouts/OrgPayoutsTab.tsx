"use client";

import { PayoutStatus } from "@prisma/client";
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
  orgPayoutListPageSchema,
  readListBody,
  type OrgPayoutListItem,
} from "@/lib/backoffice/money-list-schemas";
import { payoutApprovalWarning } from "@/lib/dashboard/hold-copy";
import { payoutStatusBadge } from "@/lib/labels/session-labels";
import { ORG_PAYOUT_PLATFORM_APPROVAL_RULE } from "@/lib/payments/payouts/payout-requirements";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";

type OrgPayoutRow = OrgPayoutListItem;

const PAGE_SIZE = 20;

type Action = "approve" | "hold" | "release";

const ALL = "all";
// Payouts waiting for an approval are the ones waiting on an operator.
const DEFAULT_STATUS: PayoutStatus = "PENDING";
/** `org` is the picked organisation's id. */
const FILTER_KEYS = ["status", "org"] as const;
type OrgPayoutParams = ListParams<(typeof FILTER_KEYS)[number]>;

const STATUSES: PayoutStatus[] = [
  "PENDING",
  "APPROVED",
  "PROCESSING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "REVERSED",
];
const STATUS_OPTIONS = [
  ...STATUSES.map((status) => ({
    value: status,
    label: payoutStatusBadge(status).label,
  })),
  { value: ALL, label: "Every status" },
];
const QUERY_KEY = ["money-org-payouts"] as const;

const statusParam = z.nativeEnum(PayoutStatus).nullable().catch(null);

/** The status the URL names: none is the default view, `all` every status. */
function statusOf(raw: string | null): PayoutStatus | typeof ALL {
  if (raw === ALL) return ALL;
  return statusParam.parse(raw) ?? DEFAULT_STATUS;
}

const COPY: Record<
  Action,
  { label: string; title: string; description: string; done: string }
> = {
  approve: {
    label: "Approve",
    title: "Co-approve this payout",
    description:
      "The organisation has approved it, and it cannot be sent without your approval. You cannot approve it here if you approved it for the organisation, or created it as one of its members. A payout you started from the back office is yours to approve.",
    done: "Payout approved",
  },
  hold: {
    label: "Hold",
    title: "Hold this payout",
    description:
      "A held payout is skipped by every payout run until it is released.",
    done: "Payout held",
  },
  release: {
    label: "Release",
    title: "Release this payout",
    description: "It can be sent once it is approved.",
    done: "Payout released",
  },
};

function actionsFor(r: OrgPayoutRow): Action[] {
  if (r.platformHeldAt) return ["release"];
  const actions: Action[] = [];
  if (r.status === "PENDING" && r.platformApprovalRequiredAt) {
    actions.push("approve");
  }
  if (r.status === "PENDING" || r.status === "APPROVED") actions.push("hold");
  return actions;
}

/** The list endpoint's filters for what the URL holds. */
function orgPayoutRequest(list: OrgPayoutParams): URLSearchParams {
  const status = statusOf(list.filters.status);
  const params = new URLSearchParams();
  if (status !== ALL) params.set("status", status);
  if (list.filters.org) params.set("orgId", list.filters.org);
  return params;
}

async function fetchOrgPayouts(filterQuery: string, page: number) {
  const params = new URLSearchParams(filterQuery);
  params.set("limit", String(PAGE_SIZE));
  params.set("offset", String((page - 1) * PAGE_SIZE));
  const res = await fetch(`/api/admin/org-payouts?${params}`);
  return readListBody(
    res,
    orgPayoutListPageSchema,
    "Failed to load organisation payouts",
  );
}

/** What the picker shows for the organisation the list is filtered to, as the list's own answer names it. */
function pickedOrganisation(
  filtered: boolean,
  organization: { name: string } | null | undefined,
): PickedRecord | null {
  if (!filtered) return null;
  if (organization === undefined) return { title: "Loading…" };
  return { title: organization?.name ?? "No organisation found" };
}

/** Who created the payout, who approved it for the organisation, and who co-approved it. */
function Approvals({ r }: Readonly<{ r: OrgPayoutRow }>) {
  const people: [string, OrgPayoutRow["createdByUser"]][] = [
    ["Created by", r.createdByUser],
    ["Organisation approval", r.orgApprovedByUser],
    ["Platform approval", r.approvedByUser],
  ];
  const named = people.filter(([, person]) => person !== null);
  if (named.length === 0) {
    return <span className="text-sm text-muted-foreground">—</span>;
  }
  return (
    <div className="space-y-2">
      {named.map(([label, person]) => (
        <div key={label}>
          <p className="text-xs text-muted-foreground">{label}</p>
          <PersonCell person={person} />
        </div>
      ))}
    </div>
  );
}

const columns: ResponsiveColumn<OrgPayoutRow>[] = [
  {
    key: "org",
    header: "Organisation",
    primary: true,
    cell: (r) => <p className="text-sm font-medium">{r.organization.name}</p>,
  },
  {
    key: "payoutId",
    header: "Payout id",
    cell: (r) => <CopyId value={r.id} label="payout id" />,
  },
  {
    key: "amount",
    header: "Amount",
    cell: (r) => formatCurrencyAmount(r.amountPaise, r.currency),
  },
  {
    key: "status",
    header: "Status",
    cell: (r) => (
      <div className="flex flex-wrap gap-1">
        <StatusBadge {...payoutStatusBadge(r.status)} />
        {r.status === "PENDING" && r.platformApprovalRequiredAt && (
          <StatusBadge label="Needs platform approval" tone="caution" />
        )}
        {r.platformHeldAt && <StatusBadge label="Held" tone="critical" />}
      </div>
    ),
  },
  { key: "people", header: "Approvals", cell: (r) => <Approvals r={r} /> },
  {
    key: "created",
    header: "Created",
    cell: (r) => <OperatorTime value={r.createdAt} />,
  },
];

type Acting = { row: OrgPayoutRow; action: Action };

/** What a co-approval lets happen; hold and release move no money. */
function approvalWarning(
  { row, action }: Acting,
  livePayoutsEnabled: boolean,
): string | undefined {
  if (action !== "approve") return undefined;
  return payoutApprovalWarning(
    livePayoutsEnabled,
    formatCurrencyAmount(row.amountPaise, row.currency),
    row.organization.name,
  );
}

/** Row actions built outside render, so the table never remounts them. */
function payoutActions(onAct: (acting: Acting) => void) {
  return function OrgPayoutAction(r: OrgPayoutRow) {
    const actions = actionsFor(r);
    return actions.length > 0 ? (
      <div className="flex gap-2">
        {actions.map((action) => (
          <Button
            key={action}
            size="sm"
            variant="outline"
            onClick={() => onAct({ row: r, action })}
          >
            {COPY[action].label}
          </Button>
        ))}
      </div>
    ) : null;
  };
}

/** Organisation payouts: co-approve those over the 30-day limit or recently re-routed, and hold or release any not yet sent. */
export function OrgPayoutsTab({
  livePayoutsEnabled,
}: Readonly<{ livePayoutsEnabled: boolean }>) {
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const [acting, setActing] = useState<Acting | null>(null);
  const rowActions = useMemo(() => payoutActions(setActing), []);

  const status = statusOf(list.filters.status);
  const orgFiltered = Boolean(list.filters.org);
  const filterQuery = orgPayoutRequest(list).toString();
  const { data, isPending, isError, isPlaceholderData, refetch } = useQuery({
    queryKey: [...QUERY_KEY, filterQuery, list.page],
    queryFn: () => fetchOrgPayouts(filterQuery, list.page),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  const run = useOpsDoor({
    success: acting ? COPY[acting.action].done : "Done",
    invalidate: [QUERY_KEY],
    onDone: () => setActing(null),
  });
  const filtered = status !== DEFAULT_STATUS || orgFiltered;
  const typed =
    acting?.action === "approve"
      ? typedWordFor(TYPED_CONFIRM_WORDS.approve, acting.row.amountPaise)
      : undefined;

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        An organisation payout {ORG_PAYOUT_PLATFORM_APPROVAL_RULE}, needs your
        approval after the organisation approves it.
      </p>
      <ResponsiveTable<OrgPayoutRow>
        toolbar={
          <FilterBar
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
              kind="organization"
              label="Organisation"
              placeholder="Organisation name"
              picked={pickedOrganisation(
                orgFiltered,
                isPlaceholderData ? undefined : data?.organization,
              )}
              onPick={(record) => list.setFilter("org", record.id)}
              onClear={() => list.setFilter("org", null)}
            />
          </FilterBar>
        }
        columns={columns}
        rows={data?.payouts ?? []}
        getRowId={(r) => r.id}
        rowActions={rowActions}
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        empty={
          filtered ? (
            <NoResults onClear={list.clear} />
          ) : (
            <EmptyState title="No organisation payouts waiting for approval" />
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
        title={acting ? COPY[acting.action].title : ""}
        description={acting ? COPY[acting.action].description : ""}
        confirmLabel={acting ? COPY[acting.action].label : ""}
        pending={run.isPending}
        requireTyped={typed}
        warning={
          acting ? approvalWarning(acting, livePayoutsEnabled) : undefined
        }
        onConfirm={(reason, confirm) =>
          acting &&
          run.mutate({
            url: `/api/admin/org-payouts/${acting.row.id}/${acting.action}`,
            body: { reason, ...(confirm ? { confirm } : {}) },
          })
        }
      />
    </div>
  );
}
