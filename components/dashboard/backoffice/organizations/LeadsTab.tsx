"use client";

import { LeadStatus } from "@prisma/client";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import {
  AllCaughtUp,
  EmptyState,
  NoResults,
} from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { ResponsiveTable } from "@/components/ui/responsive-table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { useListParams } from "@/hooks/useListParams";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import {
  leadPageSchema,
  type LeadRow,
} from "@/lib/backoffice/people-list-schemas";
import { LEAD_STATUS } from "@/lib/labels/backoffice-labels";

import { LEAD_STATUSES, leadColumns, leadName } from "./lead-columns";

const QUERY_KEY = ["admin-leads"] as const;
const PAGE_SIZE = 25;
const FILTER_KEYS = ["status"] as const;
/** New leads are the ones nobody has answered, so the tab opens on them. */
const DEFAULT_STATUS: LeadStatus = "NEW";
const LOST: LeadStatus = "CLOSED_LOST";

const statusParam = z.nativeEnum(LeadStatus).catch(DEFAULT_STATUS);
const refusalSchema = z.object({ error: z.string() });

const EMPTY_TITLE: Record<LeadStatus, string> = {
  NEW: "No new leads",
  CONTACTED: "No contacted leads",
  QUALIFIED: "No qualified leads",
  CLOSED_WON: "No won leads",
  CLOSED_LOST: "No lost leads",
};

const withCount = (label: string, count: number | undefined) =>
  count === undefined ? label : `${label} (${count})`;

interface LeadMove {
  lead: LeadRow;
  to: LeadStatus;
  reason?: string;
}

/** Moves a lead on from the status the operator saw; a refusal throws with the route's own words. */
async function moveLead({ lead, to, reason }: LeadMove): Promise<void> {
  const response = await fetch(`/api/admin/leads/${lead.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      from: lead.status,
      status: to,
      ...(reason ? { reason } : {}),
    }),
  });
  if (response.ok) return;
  const body = refusalSchema.safeParse(await response.json().catch(() => null));
  throw new Error(body.success ? body.data.error : "The lead was not moved.");
}

/** The leads the URL describes: one status, a search and a page, with each status's count. */
function useLeadsList() {
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const status = statusParam.parse(list.filters.status ?? undefined);

  const request = new URLSearchParams({
    status,
    page: String(list.page),
    limit: String(PAGE_SIZE),
  });
  if (list.q) request.set("search", list.q);
  const requestQuery = request.toString();

  const query = useQuery({
    queryKey: [...QUERY_KEY, requestQuery],
    queryFn: async () =>
      readListBody(
        await fetch(`/api/admin/leads?${requestQuery}`),
        leadPageSchema,
        "Leads could not load.",
      ),
    placeholderData: keepPreviousData,
  });
  // Only this page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    list.page,
    list.setPage,
    query.isPlaceholderData ? undefined : query.data?.pagination.total,
    PAGE_SIZE,
  );
  return { list, status, query };
}

function EmptyLeads({
  status,
  filtered,
  onClear,
}: Readonly<{ status: LeadStatus; filtered: boolean; onClear: () => void }>) {
  if (filtered) return <NoResults onClear={onClear} />;
  if (status === DEFAULT_STATUS) return <AllCaughtUp />;
  return <EmptyState title={EMPTY_TITLE[status]} />;
}

/**
 * The lead pipeline: one tab per status with its count, newest first. A row
 * opens its full message in place, and its status is a select of the moves the
 * pipeline allows. Only marking a lead lost asks why.
 */
export function LeadsTab() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { list, status, query } = useLeadsList();
  const { data, isPending, isError, refetch } = query;
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [losing, setLosing] = useState<LeadRow | null>(null);

  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
  const moved = ({ lead, to }: LeadMove) =>
    toast({ title: `${leadName(lead)} moved to ${LEAD_STATUS[to].label}` });
  const move = useMutation({
    mutationFn: moveLead,
    onSuccess: (_, change) => moved(change),
    onError: (error: Error) =>
      toast({
        title: "The lead was not moved",
        description: error.message,
        variant: "destructive",
      }),
    // A refused move usually means another operator moved it first.
    onSettled: refresh,
  });

  const toggleExpand = (id: string) =>
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const columns = leadColumns({
    expandedIds,
    busy: move.isPending,
    onToggleExpand: toggleExpand,
    onMove: (lead, to) => {
      if (to === LOST) setLosing(lead);
      else move.mutate({ lead, to });
    },
  });

  const filtered = Boolean(list.q);
  // Clear keeps the status tab: it is where the operator is, not a filter.
  const clear = () => list.setQ("");

  return (
    <>
      <Tabs
        value={status}
        onValueChange={(value) =>
          list.setFilter("status", value === DEFAULT_STATUS ? null : value)
        }
      >
        <TabsList>
          {LEAD_STATUSES.map((tab) => (
            <TabsTrigger key={tab} value={tab}>
              {withCount(LEAD_STATUS[tab].label, data?.counts[tab])}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={status} className="space-y-4">
          <ResponsiveTable<LeadRow>
            toolbar={
              <FilterBar
                search={{
                  label: "Search leads",
                  placeholder: "Organisation, contact name or email",
                  value: list.q,
                  onChange: list.setQ,
                }}
                canClear={filtered}
                onClear={clear}
              />
            }
            columns={columns}
            rows={data?.leads ?? []}
            getRowId={(lead) => lead.id}
            onRowClick={(lead) => toggleExpand(lead.id)}
            isLoading={isPending && !data}
            error={isError && !data}
            onRetry={() => void refetch()}
            empty={
              <EmptyLeads status={status} filtered={filtered} onClear={clear} />
            }
          />
          {/* Kept mounted on an empty page, so the list can always page back. */}
          {data && data.pagination.total > 0 && (
            <TablePagination
              page={data.pagination.page}
              pageSize={data.pagination.limit}
              total={data.pagination.total}
              onPageChange={list.setPage}
            />
          )}
        </TabsContent>
      </Tabs>
      <ConfirmDialog
        open={losing !== null}
        onOpenChange={(open) => {
          if (!open) setLosing(null);
        }}
        title={losing ? `Mark ${leadName(losing)} as lost?` : ""}
        description="A lost lead is closed and cannot be reopened."
        confirmLabel="Mark as lost"
        tone="destructive"
        requireReason={{
          label: "Why was it lost?",
          placeholder: "For example: chose another provider",
        }}
        onConfirm={async ({ reason }) => {
          if (!losing) return;
          // A throw keeps the dialog open with the message shown inside it.
          const parsed = opsReasonSchema.safeParse(reason ?? "");
          if (!parsed.success) {
            throw new Error(
              parsed.error.issues[0]?.message ?? "Give a reason.",
            );
          }
          const change = { lead: losing, to: LOST, reason: parsed.data };
          try {
            await moveLead(change);
          } finally {
            refresh();
          }
          moved(change);
        }}
      />
    </>
  );
}
