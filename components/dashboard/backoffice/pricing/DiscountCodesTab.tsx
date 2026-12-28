"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { Button } from "@/components/ui/button";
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
  { value: ALL, label: "All codes" },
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
    "Discount codes could not be loaded.",
  );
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
  const door = useDoor([DISCOUNT_CODES_QUERY_KEY]);
  const filtered = Boolean(list.q) || state !== null;
  const codes = data?.codes ?? [];
  const now = new Date();

  return (
    <>
      <ListPanel
        title="Discount codes"
        action={
          <Button
            variant="outline"
            className="min-h-10"
            onClick={() => setEditing("new")}
          >
            Make a code
          </Button>
        }
        filters={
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
          />
        }
        loading={isPending}
        failed={isError && !data}
        onRetry={() => void refetch()}
        errorTitle="Discount codes could not be loaded"
        isEmpty={codes.length === 0}
        empty={
          filtered ? (
            <NoResults onClear={list.clear} />
          ) : (
            <EmptyState
              title="No discount codes yet"
              description="A code takes a share or a set amount off an order at checkout."
            />
          )
        }
        stale={isPlaceholderData}
        pagination={{
          page: list.page,
          pageSize: PAGE_SIZE,
          total: data?.total ?? 0,
          onPageChange: list.setPage,
        }}
      >
        {codes.map((code) => {
          const codeState = discountCodeState(code, now);
          return (
            <ListRow
              roomy
              key={code.id}
              title={<CopyId value={code.code} label="code" />}
              detail={
                <>
                  <span className="block">
                    {describeDiscount(code)} · used {describeUses(code)}
                    {code.expiresAt && (
                      <>
                        {" · ends "}
                        <OperatorTime value={code.expiresAt} />
                      </>
                    )}
                  </span>
                  {code.description && (
                    <span className="block">{code.description}</span>
                  )}
                </>
              }
              meta={
                <StatusBadge
                  label={DISCOUNT_CODE_STATE_LABEL[codeState]}
                  tone={STATE_TONE[codeState]}
                />
              }
              actions={
                <>
                  <Button variant="ghost" onClick={() => setEditing(code)}>
                    Change
                  </Button>
                  <Button variant="outline" onClick={() => setToggling(code)}>
                    {code.isActive ? "Pause" : "Turn on"}
                  </Button>
                </>
              }
            />
          );
        })}
      </ListPanel>

      {editing && (
        <DiscountCodeForm
          code={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
      {toggling && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setToggling(null)}
          title={
            toggling.isActive
              ? `Pause ${toggling.code}?`
              : `Turn ${toggling.code} on again?`
          }
          description={
            toggling.isActive
              ? "Checkout stops taking the code until someone turns it on again. Orders already placed keep their discount."
              : "Checkout takes the code again, until it ends or is used up."
          }
          confirmLabel={toggling.isActive ? "Pause it" : "Turn it on"}
          requireReason={{}}
          onConfirm={async ({ reason }) => {
            await door(
              `${DISCOUNT_CODES_ENDPOINT}/${toggling.id}`,
              { isActive: !toggling.isActive, reason },
              toggling.isActive ? "Code paused" : "Code turned on",
              "PATCH",
            );
          }}
        />
      )}
    </>
  );
}
