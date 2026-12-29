"use client";

import {
  NewsletterMailingListMemberSource,
  NewsletterMailingListMemberStatus,
} from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ListTools } from "@/components/dashboard/backoffice/money/money-parts";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { useListParams } from "@/hooks/useListParams";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { mailingListMemberPageSchema } from "@/lib/backoffice/people-list-schemas";
import { mailingListMemberStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";

import { NEWSLETTER_API, subscriberLine } from "./newsletter-requests";

const ALL = "all";
const PER_PAGE = 50;
const FILTER_KEYS = ["status", "source"] as const;

const statusParam = z
  .nativeEnum(NewsletterMailingListMemberStatus)
  .nullable()
  .catch(null);
const sourceParam = z
  .nativeEnum(NewsletterMailingListMemberSource)
  .nullable()
  .catch(null);

const STATUS_OPTIONS = [
  { value: ALL, label: "Everyone" },
  ...Object.values(NewsletterMailingListMemberStatus).map((status) => ({
    value: status,
    label: mailingListMemberStatusBadge(status).label,
  })),
];

const SOURCE_OPTIONS = [
  { value: ALL, label: "Joined anywhere" },
  ...Object.values(NewsletterMailingListMemberSource).map((source) => ({
    value: source,
    label: humanizeEnum(source),
  })),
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
        "The list could not be loaded.",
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

  const members = data?.items ?? [];

  return (
    <ListPanel
      title="Who is on the list"
      filters={
        <div className="space-y-3">
          <ListTools
            filters={
              <FilterBar
                search={{
                  label: "Search the list",
                  placeholder: "Email or name",
                  value: list.q,
                  onChange: list.setQ,
                }}
                selects={[
                  {
                    key: "status",
                    label: "State",
                    value: status ?? ALL,
                    options: STATUS_OPTIONS,
                    onChange: setSelect("status"),
                  },
                  {
                    key: "source",
                    label: "Joined through",
                    value: source ?? ALL,
                    options: SOURCE_OPTIONS,
                    onChange: setSelect("source"),
                  },
                ]}
                canClear={filtered}
                onClear={list.clear}
              />
            }
            download={
              can("lists.export") && (
                <Button variant="outline" className="min-h-10" asChild>
                  <a href={`${NEWSLETTER_API}?${exportQuery}`}>Download CSV</a>
                </Button>
              )
            }
          />
          <p className="text-[13px] text-muted-foreground" aria-live="polite">
            {data && subscriberLine(data.stats)}
            {!data && !isError && "Counting who is on it…"}
          </p>
        </div>
      }
      loading={isPending}
      failed={isError && !data}
      onRetry={() => void refetch()}
      errorTitle="The list could not be loaded"
      isEmpty={members.length === 0}
      empty={
        filtered ? (
          <NoResults onClear={list.clear} />
        ) : (
          <EmptyState title="Nobody has joined yet" />
        )
      }
      stale={isPlaceholderData}
      // Kept on an empty page, so the list can always page back.
      pagination={
        data && {
          page: data.page,
          pageSize: data.perPage,
          total: data.total,
          onPageChange: setPage,
        }
      }
    >
      {members.map((member) => (
        <ListRow
          roomy
          key={member.id}
          title={member.name ?? member.email}
          detail={
            <>
              {member.name && <span className="block">{member.email}</span>}
              <span className="block">
                {humanizeEnum(member.source)} · joined{" "}
                <OperatorTime value={member.createdAt} kind="date" />
                {member.confirmedAt && (
                  <>
                    , confirmed{" "}
                    <OperatorTime value={member.confirmedAt} kind="date" />
                  </>
                )}
                {member.tags.length > 0 && ` · ${member.tags.join(", ")}`}
              </span>
            </>
          }
          meta={
            <StatusBadge {...mailingListMemberStatusBadge(member.status)} />
          }
        />
      ))}
    </ListPanel>
  );
}
