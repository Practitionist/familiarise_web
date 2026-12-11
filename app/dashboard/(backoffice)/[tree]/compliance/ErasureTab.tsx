"use client";

import { ErasureStatus } from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { AllCaughtUp, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { useListParams } from "@/hooks/useListParams";
import { OperatorTime } from "@/lib/time/operator-time";
import type { Tone } from "@/lib/ui/tone";

import {
  ago,
  COMPLIANCE_PAGE_SIZE,
  getPage,
  postJson,
  useInvalidate,
} from "./compliance-list";

const ERASURE_ROUTE = "/api/admin/erasure-requests";
const QUERY_KEY = "compliance-erasure";
const FILTER_KEYS = ["status"] as const;
/** The default view: the requests the Compliance badge counts. */
const OPEN = "open";
const ALL = "all";

export const erasureSchema = z.object({
  id: z.string(),
  status: z.nativeEnum(ErasureStatus),
  requestedAt: z.string(),
  reason: z.string().nullable(),
  user: z.object({
    id: z.string(),
    name: z.string().nullable(),
    email: z.string(),
  }),
});
type Erasure = z.infer<typeof erasureSchema>;

const ERASURE_BADGE: Record<ErasureStatus, { label: string; tone: Tone }> = {
  PENDING: { label: "Pending", tone: "warning" },
  IN_PROGRESS: { label: "In progress", tone: "info" },
  COMPLETED: { label: "Completed", tone: "success" },
  REJECTED: { label: "Rejected", tone: "neutral" },
};

const STATUSES = Object.values(ErasureStatus);
const viewParam = z.enum([OPEN, ALL, ...STATUSES]).catch(OPEN);
type ErasureView = z.infer<typeof viewParam>;

const VIEW_OPTIONS = [
  { value: OPEN, label: "Open" },
  ...STATUSES.map((status) => ({
    value: status,
    label: ERASURE_BADGE[status].label,
  })),
  { value: ALL, label: "All" },
];

/** The list route's filter for a view: the open queue, every request, or one status. */
function listUrl(view: ErasureView): string {
  if (view === OPEN) return `${ERASURE_ROUTE}?open=1`;
  if (view === ALL) return ERASURE_ROUTE;
  return `${ERASURE_ROUTE}?status=${view}`;
}

const isOpen = (erasure: Erasure) =>
  erasure.status === "PENDING" || erasure.status === "IN_PROGRESS";

function ErasurePerson({ erasure }: Readonly<{ erasure: Erasure }>) {
  const { basePath, can } = useBackofficeCapability();
  return (
    <PersonLink
      person={erasure.user}
      basePath={basePath}
      canOpenUsers={can("users.read")}
    />
  );
}

// No response deadline for an erasure request is defined in code, so the list
// shows when it was asked and how long ago, and no due date.
const COLUMNS: ResponsiveColumn<Erasure>[] = [
  {
    key: "requested",
    header: "Requested",
    className: "whitespace-nowrap",
    cell: (erasure) => (
      <>
        <OperatorTime value={erasure.requestedAt} />
        <span className="block text-xs text-muted-foreground">
          {ago(erasure.requestedAt)}
        </span>
      </>
    ),
  },
  {
    key: "person",
    header: "Person",
    primary: true,
    cell: (erasure) => <ErasurePerson erasure={erasure} />,
  },
  {
    key: "reason",
    header: "Reason",
    cell: (erasure) =>
      erasure.reason ? (
        <span className="line-clamp-3 max-w-sm">{erasure.reason}</span>
      ) : (
        "—"
      ),
  },
  {
    key: "status",
    header: "Status",
    cell: (erasure) => <StatusBadge {...ERASURE_BADGE[erasure.status]} />,
  },
];

/** Process and Reject, offered while a request is open. */
function ErasureActions({
  erasure,
  onDone,
}: Readonly<{ erasure: Erasure; onDone: () => void }>) {
  if (!isOpen(erasure)) return null;
  return (
    <div className="flex gap-2">
      <ConfirmDialog
        trigger={<Button size="sm">Process</Button>}
        title={`Erase ${erasure.user.email}?`}
        description="Their personal data is scrubbed for good. Refused while money is still moving for them or they still hold a live booking."
        confirmLabel="Erase"
        tone="destructive"
        requireTyped="ERASE"
        onConfirm={async () => {
          await postJson(`${ERASURE_ROUTE}/${erasure.id}/process`);
          onDone();
        }}
      />
      <ConfirmDialog
        trigger={
          <Button size="sm" variant="outline">
            Reject
          </Button>
        }
        title="Reject this erasure request?"
        description="The reason is stored on the request; the law allows a refusal only on a lawful ground."
        confirmLabel="Reject"
        requireReason={{ label: "Lawful ground for refusing" }}
        onConfirm={async ({ reason }) => {
          await postJson(`${ERASURE_ROUTE}/${erasure.id}/reject`, { reason });
          onDone();
        }}
      />
    </div>
  );
}

/** The table's renderer for a request's Process and Reject. */
function erasureRowActions(onDone: () => void) {
  return (erasure: Erasure) => (
    <ErasureActions erasure={erasure} onDone={onDone} />
  );
}

/** Erasure requests, longest waiting first; the status filter and the page live in the URL. */
export function ErasureTab() {
  const invalidate = useInvalidate();
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const view = viewParam.parse(list.filters.status ?? OPEN);
  const { page, setPage } = list;
  const { data, isPending, isError, isPlaceholderData, refetch } = useQuery({
    queryKey: [QUERY_KEY, view, page],
    queryFn: () => getPage(listUrl(view), erasureSchema, page),
    placeholderData: keepPreviousData,
  });
  // Only this page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    page,
    setPage,
    isPlaceholderData ? undefined : data?.total,
    COMPLIANCE_PAGE_SIZE,
  );
  const showOpen = () => list.setFilter("status", null);

  return (
    <div className="space-y-4">
      <ResponsiveTable<Erasure>
        toolbar={
          <FilterBar
            selects={[
              {
                key: "status",
                label: "Status",
                value: view,
                options: VIEW_OPTIONS,
                onChange: (value) =>
                  list.setFilter("status", value === OPEN ? null : value),
              },
            ]}
            canClear={view !== OPEN}
            onClear={showOpen}
          />
        }
        columns={COLUMNS}
        rows={data?.data ?? []}
        getRowId={(erasure) => erasure.id}
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        rowActions={erasureRowActions(() => invalidate(QUERY_KEY))}
        empty={
          view === OPEN ? (
            <AllCaughtUp title="No open erasure requests" />
          ) : (
            <NoResults onClear={showOpen} />
          )
        }
      />
      {/* Kept mounted on an empty page, so the list can always page back. */}
      {data && data.total > 0 && (
        <TablePagination
          page={data.page}
          pageSize={COMPLIANCE_PAGE_SIZE}
          total={data.total}
          onPageChange={setPage}
        />
      )}
    </div>
  );
}
