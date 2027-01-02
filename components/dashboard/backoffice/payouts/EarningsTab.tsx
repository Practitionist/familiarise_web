"use client";

import { EarningStatus } from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Figures,
  rupees,
  RowActions,
} from "@/components/dashboard/backoffice/money/money-parts";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import {
  RecordPicker,
  type PickedRecord,
} from "@/components/dashboard/backoffice/RecordPicker";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { useListParams, type ListParams } from "@/hooks/useListParams";
import { useCaseLink, usePaymentView } from "@/hooks/usePaymentView";
import {
  earningListPageSchema,
  readListBody,
  type EarningListItem,
  type PersonRef,
} from "@/lib/backoffice/money-list-schemas";
import {
  HOLD_REASON_WORDS,
  LIFTABLE_HOLDS,
} from "@/lib/backoffice/payout-words";
import {
  paymentViewHeaders,
  type PaymentViewRequest,
} from "@/lib/backoffice/payment-view-request";
import { formatPerson } from "@/lib/backoffice/person";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import type { Tone } from "@/lib/ui/tone";

const PAGE_SIZE = 20;
const ALL = "all";
// Held earnings are the ones waiting on a person, so the tab opens on them.
const DEFAULT_STATUS: EarningStatus = "HELD";
/** `expert` is the picked person's user id; `expertProfileId` is what a link from a payment carries. */
const FILTER_KEYS = ["status", "expert", "expertProfileId"] as const;
type EarningParams = ListParams<(typeof FILTER_KEYS)[number]>;

const STATUS_WORDS: Record<EarningStatus, { label: string; tone: Tone }> = {
  HELD: { label: "Held", tone: "warning" },
  PENDING: { label: "In the refund window", tone: "caution" },
  PENDING_TRUST: { label: "Waiting for the organisation", tone: "caution" },
  READY: { label: "Ready to pay", tone: "info" },
  BATCHED: { label: "In a payout", tone: "info" },
  PAID: { label: "Paid", tone: "success" },
  REFUNDED: { label: "Refunded", tone: "neutral" },
};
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
    label: STATUS_WORDS[status].label,
  })),
  { value: ALL, label: "All" },
];
const QUERY_KEY = ["money-earnings"] as const;

const statusParam = z.nativeEnum(EarningStatus).nullable().catch(null);

/** The status the URL names: none is the default view, `all` every status. */
function statusOf(raw: string | null): EarningStatus | typeof ALL {
  if (raw === ALL) return ALL;
  return statusParam.parse(raw) ?? DEFAULT_STATUS;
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

async function fetchEarnings(
  filterQuery: string,
  page: number,
  view: PaymentViewRequest,
) {
  const params = new URLSearchParams(filterQuery);
  params.set("limit", String(PAGE_SIZE));
  params.set("offset", String((page - 1) * PAGE_SIZE));
  const res = await fetch(`/api/admin/earnings?${params}`, {
    headers: paymentViewHeaders(view),
  });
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

type Acting = { row: EarningListItem; kind: "hold" | "release" };

/** What a person may do here: hold pay not yet in a payout, or lift a hold that is an admin's to lift. */
function actionFor(row: EarningListItem): Acting["kind"] | null {
  if (row.status === "HELD")
    return row.holds.some((hold) => LIFTABLE_HOLDS.has(hold.reason))
      ? "release"
      : null;
  if (row.status === "PENDING" || row.status === "READY") return "hold";
  return null;
}

const expertName = (row: EarningListItem) =>
  formatPerson(row.expertProfile.user).primary;

/** What holds the pay back, or when it is free. */
function HoldLines({
  row,
  basePath,
}: Readonly<{ row: EarningListItem; basePath: string }>) {
  if (row.holds.length > 0)
    return (
      <>
        {row.holds.map((hold) => (
          <span
            key={`${hold.reason}-${hold.placedAt}`}
            className="block text-foreground"
          >
            {hold.supportCase ? (
              <>
                Held on{" "}
                <Link
                  href={`${basePath}/support/c_${hold.supportCase.id}`}
                  className="relative z-10 font-medium underline underline-offset-4"
                >
                  case {hold.supportCase.referenceNumber ?? "with no number"}
                </Link>
              </>
            ) : (
              HOLD_REASON_WORDS[hold.reason]
            )}{" "}
            since <OperatorTime value={hold.placedAt} kind="date" />
            {hold.note && `: ${hold.note}`}
          </span>
        ))}
      </>
    );
  if (!row.holdUntilAt || row.status !== "PENDING") return null;
  return (
    <span className="block">
      Free from <OperatorTime value={row.holdUntilAt} />
    </span>
  );
}

/** Holds one session's pay, or lifts the holds an admin may lift. */
function EarningDialog({
  acting,
  onClose,
}: Readonly<{ acting: Acting; onClose: () => void }>) {
  const door = useDoor([QUERY_KEY]);
  const { row, kind } = acting;
  const name = expertName(row);
  const share = rupees(row.expertSharePaise);
  const hold = kind === "hold";
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={hold ? `Hold ${name}’s ${share}?` : `Let ${name}’s ${share} go?`}
      description={
        hold
          ? "No payout takes it until someone lets it go. No money moves, and the person who paid sees nothing."
          : "It becomes payable once its refund window is over, unless something else still holds it. Another hold, a refund on its way or an open dispute keeps it back."
      }
      confirmLabel={hold ? "Hold it" : "Let it go"}
      requireReason={{ label: "Why" }}
      onConfirm={async ({ reason }) => {
        await door(
          `/api/admin/earnings/${row.id}/${kind}`,
          { reason },
          (data) => {
            if (hold) return `${share} is held`;
            // The door answers the status it left the pay in.
            return data.status === "HELD"
              ? `That hold is lifted, but something else still holds the ${share}`
              : `${share} is no longer held`;
          },
        );
      }}
    />
  );
}

/** Experts' pay, session by session, opening on what is held, with a hold or a release on each. */
export function EarningsTab() {
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const { basePath } = useBackofficeCapability();
  const view = usePaymentView();
  const keepCase = useCaseLink();
  const [acting, setActing] = useState<Acting | null>(null);

  const status = statusOf(list.filters.status);
  const expertFiltered = Boolean(
    list.filters.expert || list.filters.expertProfileId,
  );
  const filterQuery = earningRequest(list).toString();
  const { data, isPending, isError, isPlaceholderData, refetch } = useQuery({
    queryKey: [...QUERY_KEY, filterQuery, list.page, view.viewId],
    queryFn: () => fetchEarnings(filterQuery, list.page, view),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  const filtered =
    status !== DEFAULT_STATUS || expertFiltered || Boolean(list.q);
  const setExpert = (userId: string | null) =>
    list.setParams({ filters: { expert: userId, expertProfileId: null } });
  const rows = data?.earnings ?? [];

  return (
    <>
      <ListPanel
        title={status === ALL ? "All pay" : STATUS_WORDS[status].label}
        filters={
          <FilterBar
            search={{
              label: "Search pay by payment",
              placeholder: "Payment or order number",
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
        loading={isPending && !data}
        failed={isError && !data}
        onRetry={() => void refetch()}
        errorTitle="Experts’ pay could not be loaded"
        stale={isPlaceholderData}
        isEmpty={rows.length === 0}
        empty={
          filtered ? (
            <NoResults onClear={list.clear} />
          ) : (
            <EmptyState
              title="No pay is held"
              description="Pay shows here when a case, a dispute or one of us holds it back."
            />
          )
        }
        pagination={{
          page: list.page,
          pageSize: PAGE_SIZE,
          total: data?.pagination.total ?? 0,
          onPageChange: list.setPage,
        }}
      >
        {rows.map((row) => {
          const kind = actionFor(row);
          const booking = row.payment?.booking;
          return (
            <ListRow
              roomy
              key={row.id}
              href={keepCase(`${basePath}/payments/${row.paymentId}`)}
              title={expertName(row)}
              detail={
                <>
                  <span className="block">
                    {booking
                      ? `${SESSION_TYPE_LABEL[booking.type]}: ${booking.title}`
                      : "No booking"}
                    {row.payment?.buyer &&
                      ` · paid by ${formatPerson(row.payment.buyer).primary}`}
                  </span>
                  <HoldLines row={row} basePath={basePath} />
                </>
              }
              meta={
                <Figures amount={rupees(row.expertSharePaise)}>
                  {status === ALL && (
                    <StatusBadge {...STATUS_WORDS[row.status]} />
                  )}
                </Figures>
              }
              actions={
                <RowActions width="sm">
                  {kind && (
                    <Button
                      variant="outline"
                      onClick={() => setActing({ row, kind })}
                    >
                      {kind === "hold" ? "Hold" : "Let it go"}
                    </Button>
                  )}
                </RowActions>
              }
            />
          );
        })}
      </ListPanel>
      {acting && (
        <EarningDialog acting={acting} onClose={() => setActing(null)} />
      )}
    </>
  );
}
