"use client";

import {
  NewsletterMailingListMemberSource,
  NewsletterMailingListMemberStatus,
} from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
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
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  mailingListMemberPageSchema,
  type MailingListMemberPage,
} from "@/lib/backoffice/people-list-schemas";
import { mailingListMemberStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";

import { NEWSLETTER_API, subscriberLine } from "./newsletter-requests";

const ALL = "all";
const PER_PAGE = 50;
const FILTER_KEYS = ["status", "source"] as const;

type MailingListMember = MailingListMemberPage["items"][number];

const statusParam = z
  .nativeEnum(NewsletterMailingListMemberStatus)
  .nullable()
  .catch(null);
const sourceParam = z
  .nativeEnum(NewsletterMailingListMemberSource)
  .nullable()
  .catch(null);

const STATUS_OPTIONS = [
  { value: ALL, label: "All statuses" },
  ...Object.values(NewsletterMailingListMemberStatus).map((status) => ({
    value: status,
    label: mailingListMemberStatusBadge(status).label,
  })),
];

const SOURCE_OPTIONS = [
  { value: ALL, label: "All sources" },
  ...Object.values(NewsletterMailingListMemberSource).map((source) => ({
    value: source,
    label: humanizeEnum(source),
  })),
];

const COLUMNS: ResponsiveColumn<MailingListMember>[] = [
  {
    key: "email",
    header: "Email",
    primary: true,
    cell: (row) => (
      <div>
        <p className="font-medium">{row.email}</p>
        {row.name && (
          <p className="text-xs text-muted-foreground">{row.name}</p>
        )}
      </div>
    ),
  },
  {
    key: "status",
    header: "Status",
    cell: (row) => (
      <StatusBadge
        {...mailingListMemberStatusBadge(row.status)}
        withDot
        size="sm"
      />
    ),
  },
  {
    key: "source",
    header: "Source",
    className: "text-sm text-muted-foreground",
    cell: (row) => humanizeEnum(row.source),
  },
  {
    key: "tags",
    header: "Tags",
    className: "text-sm text-muted-foreground",
    cell: (row) => (row.tags.length > 0 ? row.tags.join(", ") : "—"),
  },
  {
    key: "joined",
    header: "Signed up",
    cell: (row) => <OperatorTime value={row.createdAt} kind="date" />,
  },
  {
    key: "confirmed",
    header: "Confirmed",
    cell: (row) => <OperatorTime value={row.confirmedAt} kind="date" />,
  },
];

/** The list route's filters for what the URL holds; the CSV export sends the same. */
function filterQuery(
  status: string | null,
  source: string | null,
  search: string,
): URLSearchParams {
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (source) params.set("source", source);
  if (search) params.set("search", search);
  return params;
}

/** Everyone on the mailing list: one line of totals and the list, its filters and page in the URL. */
export function NewsletterSubscribers() {
  const { can } = useBackofficeCapability();
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const status = statusParam.parse(list.filters.status);
  const source = sourceParam.parse(list.filters.source);
  const filters = filterQuery(status, source, list.q).toString();
  const { page, setPage } = list;

  const { data, isPending, isError, isPlaceholderData, refetch } = useQuery({
    queryKey: ["admin-newsletter", filters, page],
    queryFn: async () => {
      const params = new URLSearchParams(filters);
      params.set("page", String(page));
      params.set("perPage", String(PER_PAGE));
      return readListBody(
        await fetch(`${NEWSLETTER_API}?${params}`),
        mailingListMemberPageSchema,
        "Subscribers could not load.",
      );
    },
    // Paging or filtering keeps the totals line and the rows while the next page loads.
    placeholderData: keepPreviousData,
  });
  // Only this page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    page,
    setPage,
    isPlaceholderData ? undefined : data?.total,
    PER_PAGE,
  );

  const filtered = Boolean(list.q) || status !== null || source !== null;
  const setSelect = (key: (typeof FILTER_KEYS)[number]) => (value: string) =>
    list.setFilter(key, value === ALL ? null : value);
  const exportQuery = new URLSearchParams(filters);
  exportQuery.set("format", "csv");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {data ? subscriberLine(data.stats) : "Counting subscribers…"}
        </p>
        {can("lists.export") && (
          <Button variant="outline" size="sm" asChild>
            <a href={`${NEWSLETTER_API}?${exportQuery}`}>
              <Download className="mr-2 h-4 w-4" /> Export CSV
            </a>
          </Button>
        )}
      </div>
      <ResponsiveTable<MailingListMember>
        toolbar={
          <FilterBar
            search={{
              label: "Search subscribers",
              placeholder: "Search by email or name",
              value: list.q,
              onChange: list.setQ,
            }}
            selects={[
              {
                key: "status",
                label: "Status",
                value: status ?? ALL,
                options: STATUS_OPTIONS,
                onChange: setSelect("status"),
              },
              {
                key: "source",
                label: "Source",
                value: source ?? ALL,
                options: SOURCE_OPTIONS,
                onChange: setSelect("source"),
              },
            ]}
            canClear={filtered}
            onClear={list.clear}
          />
        }
        columns={COLUMNS}
        rows={data?.items ?? []}
        getRowId={(row) => row.id}
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        empty={
          filtered ? (
            <NoResults onClear={list.clear} />
          ) : (
            <EmptyState title="No one has signed up yet" />
          )
        }
      />
      {/* Kept mounted on an empty page, so the list can always page back. */}
      {data && data.total > 0 && (
        <TablePagination
          page={data.page}
          pageSize={data.perPage}
          total={data.total}
          onPageChange={setPage}
        />
      )}
    </div>
  );
}
