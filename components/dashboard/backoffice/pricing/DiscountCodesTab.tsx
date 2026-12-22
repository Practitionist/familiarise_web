"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { z } from "zod";

import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { ReasonDialog } from "@/components/dashboard/backoffice/money/ReasonDialog";
import { useOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { Button } from "@/components/ui/button";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { useListParams } from "@/hooks/useListParams";
import {
  DISCOUNT_CODE_STATES,
  DISCOUNT_CODE_STATE_LABEL,
  describeDiscount,
  describeUses,
  discountCodePageSchema,
  discountCodeState,
  type DiscountCodeRow,
  type DiscountCodeState,
} from "@/lib/backoffice/discount-codes";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { OperatorTime } from "@/lib/time/operator-time";

import {
  DISCOUNT_CODES_ENDPOINT,
  DISCOUNT_CODES_QUERY_KEY,
  DiscountCodeForm,
} from "./DiscountCodeForm";

const PAGE_SIZE = 20;
const ALL = "all";
const FILTER_KEYS = ["state"] as const;

const STATE_OPTIONS = [
  { value: ALL, label: "Every state" },
  ...DISCOUNT_CODE_STATES.map((state) => ({
    value: state,
    label: DISCOUNT_CODE_STATE_LABEL[state],
  })),
];

const STATE_TONE: Record<DiscountCodeState, "success" | "warning" | "neutral"> =
  {
    ACTIVE: "success",
    PAUSED: "warning",
    EXPIRED: "neutral",
    USED_UP: "neutral",
  };

const stateParam = z.enum(DISCOUNT_CODE_STATES).nullable().catch(null);

async function fetchCodes(filterQuery: string, page: number) {
  const params = new URLSearchParams(filterQuery);
  params.set("page", String(page));
  params.set("limit", String(PAGE_SIZE));
  return readListBody(
    await fetch(`${DISCOUNT_CODES_ENDPOINT}?${params}`),
    discountCodePageSchema,
    "Discount codes could not load.",
  );
}

function StateBadge({ code }: Readonly<{ code: DiscountCodeRow }>) {
  const state = discountCodeState(code, new Date());
  return (
    <StatusBadge
      label={DISCOUNT_CODE_STATE_LABEL[state]}
      tone={STATE_TONE[state]}
    />
  );
}

const COLUMNS: ResponsiveColumn<DiscountCodeRow>[] = [
  {
    key: "code",
    header: "Code",
    primary: true,
    cell: (c) => (
      <span className="block min-w-0 space-y-0.5">
        <CopyId value={c.code} label="code" />
        {c.description && (
          <span className="block text-xs font-normal text-muted-foreground">
            {c.description}
          </span>
        )}
      </span>
    ),
  },
  { key: "gives", header: "What it gives", cell: describeDiscount },
  {
    key: "used",
    header: "Used",
    className: "tabular-nums",
    cell: describeUses,
  },
  {
    key: "expires",
    header: "Expires",
    cell: (c) => <OperatorTime value={c.expiresAt} fallback="Never" />,
  },
  {
    key: "state",
    header: "State",
    cell: (c) => <StateBadge code={c} />,
  },
];

/** Row actions built outside render, so the table never remounts them. */
function codeActions(
  onEdit: (code: DiscountCodeRow) => void,
  onToggle: (code: DiscountCodeRow) => void,
) {
  return function CodeActions(c: DiscountCodeRow) {
    return (
      <div className="flex items-center justify-end gap-1">
        <Button size="sm" variant="ghost" onClick={() => onEdit(c)}>
          Edit
        </Button>
        <Button size="sm" variant="outline" onClick={() => onToggle(c)}>
          {c.isActive ? "Pause" : "Resume"}
        </Button>
      </div>
    );
  };
}

/** The form's target: a stored code to edit, or "new". */
type Editing = DiscountCodeRow | "new" | null;

/**
 * Discount codes by code and state. A code is created and edited in one form,
 * paused or resumed with a reason, and never deleted.
 */
export function DiscountCodesTab() {
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const [editing, setEditing] = useState<Editing>(null);
  const [toggling, setToggling] = useState<DiscountCodeRow | null>(null);
  const rowActions = useMemo(() => codeActions(setEditing, setToggling), []);

  const state = stateParam.parse(list.filters.state);
  const request = new URLSearchParams();
  if (list.q) request.set("q", list.q);
  if (state) request.set("state", state);
  const filterQuery = request.toString();

  const { data, isPending, isError, isPlaceholderData, refetch } = useQuery({
    queryKey: [...DISCOUNT_CODES_QUERY_KEY, filterQuery, list.page],
    queryFn: () => fetchCodes(filterQuery, list.page),
    placeholderData: keepPreviousData,
  });
  // Only a page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    list.page,
    list.setPage,
    isPlaceholderData || !data ? undefined : data.total,
    PAGE_SIZE,
  );

  const toggle = useOpsDoor({
    success: toggling?.isActive ? "Code paused" : "Code resumed",
    invalidate: [DISCOUNT_CODES_QUERY_KEY],
    onDone: () => setToggling(null),
  });
  const filtered = Boolean(list.q) || state !== null;
  const newCode = (
    <Button size="sm" onClick={() => setEditing("new")}>
      <Plus className="mr-1 h-4 w-4" /> New code
    </Button>
  );

  return (
    <div className="space-y-4">
      <ResponsiveTable<DiscountCodeRow>
        toolbar={
          <FilterBar
            search={{
              label: "Search discount codes",
              placeholder: "Code",
              value: list.q,
              onChange: list.setQ,
            }}
            selects={[
              {
                key: "state",
                label: "State",
                value: state ?? ALL,
                options: STATE_OPTIONS,
                onChange: (value) =>
                  list.setFilter("state", value === ALL ? null : value),
              },
            ]}
            canClear={filtered}
            onClear={list.clear}
          >
            {newCode}
          </FilterBar>
        }
        columns={COLUMNS}
        rows={data?.codes ?? []}
        getRowId={(c) => c.id}
        rowActions={rowActions}
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        empty={
          filtered ? (
            <NoResults onClear={list.clear} />
          ) : (
            <EmptyState
              title="No discount codes yet"
              description="A code takes a percentage or a fixed amount off an order at checkout."
            />
          )
        }
      />
      {(data?.total ?? 0) > 0 && (
        <TablePagination
          page={list.page}
          pageSize={PAGE_SIZE}
          total={data?.total ?? 0}
          onPageChange={list.setPage}
        />
      )}

      {editing && (
        <DiscountCodeForm
          code={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}

      <ReasonDialog
        open={toggling !== null}
        onOpenChange={(open) => !open && setToggling(null)}
        title={
          toggling?.isActive
            ? `Pause ${toggling.code}`
            : `Resume ${toggling?.code ?? ""}`
        }
        description={
          toggling?.isActive
            ? "Checkout stops accepting the code until it is resumed."
            : "Checkout accepts the code again, within its expiry and use limit."
        }
        confirmLabel={toggling?.isActive ? "Pause" : "Resume"}
        pending={toggle.isPending}
        onConfirm={(reason) =>
          toggling &&
          toggle.mutate({
            url: `${DISCOUNT_CODES_ENDPOINT}/${toggling.id}`,
            body: { isActive: !toggling.isActive, reason },
            method: "PATCH",
          })
        }
      />
    </div>
  );
}
