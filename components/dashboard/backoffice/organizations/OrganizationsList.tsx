"use client";

import { OrgStatus } from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import {
  AllCaughtUp,
  EmptyState,
  NoResults,
} from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { ResponsiveTable } from "@/components/ui/responsive-table";
import { listViewKey, useListKeyboardNav } from "@/hooks/useListKeyboardNav";
import { useListParams } from "@/hooks/useListParams";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  organizationListPageSchema,
  type OrganizationListItem,
} from "@/lib/backoffice/people-list-schemas";
import { ORG_STATUS } from "@/lib/labels/backoffice-labels";

import {
  ALL_ORGANIZATION_COLUMNS,
  NEEDS_ACTION_COLUMNS,
} from "./organization-columns";
import {
  ORGANIZATIONS_QUERY_KEY,
  SsoApproveActions,
} from "./SsoApproveActions";

export type OrganizationsView = "all" | "needs-action";

const PAGE_SIZE = 25;
const ALL_STATUSES = "all";
const FILTER_KEYS = ["status"] as const;
const statusParam = z.nativeEnum(OrgStatus).nullable().catch(null);

const STATUS_OPTIONS = [
  { value: ALL_STATUSES, label: "All statuses" },
  ...Object.values(OrgStatus).map((status) => ({
    value: status,
    label: ORG_STATUS[status].label,
  })),
];

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next organisation" },
  { keys: "k", does: "Previous organisation" },
  { keys: "Enter", does: "Open the organisation" },
  { keys: "?", does: "Show this list" },
];

const approveActions = (org: OrganizationListItem) => (
  <SsoApproveActions org={org} />
);

/** The list the URL describes: its status, search and page, in one view. */
function useOrganizationsList(view: OrganizationsView) {
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const status = statusParam.parse(list.filters.status);

  const request = new URLSearchParams({
    page: String(list.page),
    limit: String(PAGE_SIZE),
  });
  if (view === "needs-action") request.set("view", view);
  if (status) request.set("status", status);
  if (list.q) request.set("search", list.q);
  const requestQuery = request.toString();

  const query = useQuery({
    queryKey: [...ORGANIZATIONS_QUERY_KEY, requestQuery],
    queryFn: async () =>
      readListBody(
        await fetch(`/api/admin/organizations?${requestQuery}`),
        organizationListPageSchema,
        "Organizations could not load.",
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

function EmptyOrganizations({
  view,
  filtered,
  onClear,
}: Readonly<{
  view: OrganizationsView;
  filtered: boolean;
  onClear: () => void;
}>) {
  if (filtered) return <NoResults onClear={onClear} />;
  if (view === "needs-action") return <AllCaughtUp />;
  return <EmptyState title="No organisations yet" />;
}

/**
 * Organisations as a table whose search, status and page live in the URL.
 * `needs-action` lists only those waiting on an operator, each with why and
 * the approval it can take here.
 */
export function OrganizationsList({
  view,
}: Readonly<{ view: OrganizationsView }>) {
  const router = useRouter();
  const { basePath } = useBackofficeCapability();
  const { list, status, query } = useOrganizationsList(view);
  const { data, isPending, isError, refetch } = query;
  const [cursor, setCursor] = useState(-1);
  const [helpOpen, setHelpOpen] = useState(false);

  const rows = data?.data ?? [];
  const orgHref = (org: OrganizationListItem) =>
    `${basePath}/organizations/${encodeURIComponent(org.id)}`;
  const index = Math.min(cursor, rows.length - 1);
  useListKeyboardNav({
    count: rows.length,
    index,
    onMove: setCursor,
    onOpen: (at) => router.push(orgHref(rows[at])),
    keys: { "?": () => setHelpOpen(true) },
    resetKey: `${view}|${listViewKey(list)}`,
  });
  const cursorRow = index >= 0 ? rows[index] : undefined;

  const filtered = Boolean(list.q) || status !== null;
  const clear = () => {
    setCursor(-1);
    list.clear();
  };

  return (
    <div className="space-y-4">
      <ResponsiveTable<OrganizationListItem>
        toolbar={
          <FilterBar
            search={{
              label: "Search organisations",
              placeholder: "Name, domain, GSTIN or owner email",
              value: list.q,
              onChange: list.setQ,
            }}
            selects={[
              {
                key: "status",
                label: "Status",
                value: status ?? ALL_STATUSES,
                options: STATUS_OPTIONS,
                onChange: (value) =>
                  list.setFilter(
                    "status",
                    value === ALL_STATUSES ? null : value,
                  ),
              },
            ]}
            canClear={filtered}
            onClear={clear}
          />
        }
        columns={
          view === "needs-action"
            ? NEEDS_ACTION_COLUMNS
            : ALL_ORGANIZATION_COLUMNS
        }
        rows={rows}
        getRowId={(org) => org.id}
        getRowHref={orgHref}
        rowActions={view === "needs-action" ? approveActions : undefined}
        currentRowId={cursorRow?.id ?? null}
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        empty={
          <EmptyOrganizations view={view} filtered={filtered} onClear={clear} />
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
      <ShortcutsSheet
        open={helpOpen}
        onOpenChange={setHelpOpen}
        shortcuts={SHORTCUTS}
      />
    </div>
  );
}
