"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { DateRangeMenu } from "@/components/dashboard/DateRangeMenu";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { More } from "@/components/dashboard/form/parts";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Panel } from "@/components/dashboard/Panel";
import { Segmented } from "@/components/dashboard/Segmented";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import { useIsDesktop } from "@/hooks/use-media-query";
import { pushUrl, replaceUrl } from "@/lib/navigation/history";
import { parseCaseKey } from "@/lib/support/case-key";
import { CASE_TOPICS, CASE_TOPIC_LABEL } from "@/lib/support/case-topic";
import { throwSupportError } from "@/lib/support/error-copy";
import {
  INBOX_CHIPS,
  INBOX_FILTER_KEYS,
  INBOX_STATUSES,
  INBOX_TABS,
  INBOX_VIEWS,
  INBOX_VIEW_LABEL,
  type InboxFilterKey,
  type InboxView,
} from "@/lib/support/inbox-query";
import { supportKeys } from "@/lib/support/support-keys";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { humanizeEnum } from "@/lib/ui/tone";
import { inboxCountsResponseSchema } from "@/schemas/backoffice/support-inbox";
import type { ArticleLink } from "@/types/support-case";
import type { CaseTopic } from "@/lib/support/case-topic";
import { cn } from "@/utils/tailwind";

import { CaseList } from "./CaseList";
import { CasePane } from "./CasePane";
import { RecordComplaintDialog } from "./RecordComplaintDialog";
import { StaffSupportComposeDialog } from "./StaffSupportComposeDialog";
import { CASE_PARAM, useInboxList } from "./useInboxList";
import { SPLIT_QUERY, useSplitView } from "./useInboxList";

const ANY = "any";
const DEFAULT_VIEW: InboxView = "needs-reply";
const withAny = (
  label: string,
  options: { value: string; label: string }[],
) => [{ value: ANY, label }, ...options];

const viewOf = (raw: string | null): InboxView =>
  INBOX_VIEWS.find((view) => view === raw) ?? DEFAULT_VIEW;

/** Every tab and chip count from one request; a case change refreshes it with the list. */
function useInboxCounts() {
  return useQuery({
    queryKey: supportKeys.inboxCounts(),
    staleTime: 60_000,
    queryFn: async () => {
      const res = await fetch("/api/staff/support-inbox/counts");
      if (!res.ok) await throwSupportError(res, "support inbox counts");
      return inboxCountsResponseSchema.parse(await res.json()).counts;
    },
  });
}

/** The address with this case chosen, keeping the view and filters. */
function addressWith(key: string): string {
  const params = new URLSearchParams(window.location.search);
  params.set(CASE_PARAM, key);
  return `${window.location.pathname}?${params.toString()}`;
}

/**
 * The chosen case of the split view lives in the address, so Back and reload
 * work. A screen too narrow to split opens that case's own page instead.
 */
function useChosenCase(split: boolean) {
  const router = useRouter();
  const { rows, caseHref } = useInboxList();
  const param = useSearchParams().get(CASE_PARAM);
  const chosen = parseCaseKey(param)?.kind === "case" ? param : null;
  const first = rows[0]?.key;

  const arrived = useRef(false);
  useEffect(() => {
    if (arrived.current) return;
    arrived.current = true;
    if (chosen && !window.matchMedia?.(SPLIT_QUERY).matches)
      router.replace(caseHref(chosen));
  }, [chosen, caseHref, router]);

  // Written down once shown, so a list that reorders never swaps the case being answered.
  useEffect(() => {
    if (split && !chosen && first) replaceUrl(addressWith(first));
  }, [split, chosen, first]);

  return {
    chosen: split ? (chosen ?? first ?? null) : null,
    choose: (key: string) => {
      if (key !== chosen) pushUrl(addressWith(key));
    },
  };
}

export function SupportInboxShell({
  articles,
  helpArticles,
}: Readonly<{
  articles: Record<CaseTopic, ArticleLink[]>;
  helpArticles: ArticleLink[];
}>) {
  const list = useListParams({ filterKeys: INBOX_FILTER_KEYS });
  const { basePath, can } = useBackofficeCapability();
  const figuresHref = `${basePath}/support/figures`;
  const roomy = useIsDesktop();
  const counts = useInboxCounts().data;
  const f = list.filters;
  const { zone } = useViewerZone();
  const view = viewOf(f.view);
  const setView = (next: InboxView) =>
    list.setFilter("view", next === DEFAULT_VIEW ? null : next);
  const pick = (key: InboxFilterKey) => (value: string) =>
    list.setFilter(key, value === ANY ? null : value);
  const [composeOpen, setComposeOpen] = useState(false);
  const [complaintOpen, setComplaintOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [searchReset, setSearchReset] = useState(0);
  const tools = useRef<HTMLDivElement | null>(null);
  const { wide, layout, choose: chooseLayout, split } = useSplitView();
  const { chosen, choose } = useChosenCase(split);

  const sort =
    f.sort ??
    (view === "needs-reply" || view === "sla-at-risk" ? "sla" : "activity");
  const activeFilterCount = INBOX_FILTER_KEYS.filter(
    (key) => key !== "view" && f[key] !== null,
  ).length;
  const clearFilters = () => {
    setSearchReset((reset) => reset + 1);
    list.setParams({
      q: "",
      filters: Object.fromEntries(
        INBOX_FILTER_KEYS.filter((key) => key !== "view").map((key) => [
          key,
          null,
        ]),
      ),
    });
  };
  // A chip shows while its view holds a case, or while it is the open view so it can be left.
  const chips: InboxView[] = [
    ...INBOX_CHIPS.filter((chip) => chip === view || (counts?.[chip] ?? 0) > 0),
    ...(view === "self-serve" ? [view] : []),
  ];
  const moreClass = cn(!filtersOpen && "hidden lg:block");

  const caseList = (
    <CaseList
      activeKey={chosen}
      split={split}
      onChoose={choose}
      filtered={
        !!list.q ||
        INBOX_FILTER_KEYS.some(
          (key) => key !== "view" && key !== "sort" && f[key] !== null,
        )
      }
      onClearFilters={clearFilters}
      onFocusSearch={() =>
        tools.current
          ?.querySelector<HTMLInputElement>('input[type="search"]')
          ?.focus()
      }
    />
  );

  return (
    <div>
      <PageHeader
        title="Support"
        description={
          sort === "sla" ? "Nearest deadline first." : "Latest message first."
        }
        actions={
          // One row on a phone, the other two behind a menu; wraps beside the title on a tablet.
          <div className="flex items-center gap-2 sm:max-w-[340px] sm:flex-wrap sm:justify-end lg:max-w-none">
            {roomy && can("analytics.read") && (
              <Button asChild variant="outline" className="min-h-10">
                <Link href={figuresHref}>How we’re doing</Link>
              </Button>
            )}
            {roomy && (
              <Button
                variant="outline"
                className="min-h-10"
                onClick={() => setComplaintOpen(true)}
              >
                Note a complaint
              </Button>
            )}
            <Button
              className="min-h-10 flex-1 sm:flex-none"
              onClick={() => setComposeOpen(true)}
            >
              Write to someone
            </Button>
            {!roomy && (
              <More
                items={[
                  ...(can("analytics.read")
                    ? [{ label: "How we’re doing", href: figuresHref }]
                    : []),
                  {
                    label: "Note a complaint",
                    onSelect: () => setComplaintOpen(true),
                  },
                ]}
              />
            )}
          </div>
        }
      />
      {/* The views are tabs over one panel, which shows the chosen one. */}
      <Tabs
        value={view}
        onValueChange={(next) => setView(viewOf(next))}
        className="space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="min-w-0 max-w-full overflow-x-auto">
              <TabsList aria-label="Views">
                {INBOX_TABS.map((tab) => (
                  <TabsTrigger key={tab} value={tab}>
                    {INBOX_VIEW_LABEL[tab]}
                    {counts && (
                      <span className="ml-1.5 tabular-nums text-muted-foreground">
                        {counts[tab]}
                      </span>
                    )}
                  </TabsTrigger>
                ))}
              </TabsList>
            </div>
            {chips.map((chip) => (
              <Button
                key={chip}
                variant={chip === view ? "secondary" : "outline"}
                className="min-h-10 rounded-full"
                aria-pressed={chip === view}
                onClick={() => setView(chip === view ? DEFAULT_VIEW : chip)}
              >
                {INBOX_VIEW_LABEL[chip]}
                {chip !== "self-serve" && counts && (
                  <span className="ml-1.5 tabular-nums text-muted-foreground">
                    {counts[chip]}
                  </span>
                )}
              </Button>
            ))}
          </div>
          {wide && (
            <Segmented
              label="View"
              value={layout}
              options={[
                { value: "split", label: "Split" },
                { value: "list", label: "List" },
              ]}
              onChange={chooseLayout}
            />
          )}
        </div>

        <TabsContent value={view} className="mt-0">
          <Panel>
            <div
              ref={tools}
              className="space-y-2 border-b border-border px-4 py-3 sm:px-5"
            >
              <FilterBar
                key={searchReset}
                search={{
                  label: "Search cases",
                  placeholder: "Name, email, phone, case or payment number",
                  value: list.q,
                  onChange: list.setQ,
                }}
                selects={[
                  {
                    key: "sort",
                    label: "Order",
                    value: sort,
                    options: [
                      { value: "sla", label: "Due first" },
                      { value: "activity", label: "Newest message first" },
                    ],
                    onChange: pick("sort"),
                  },
                  {
                    key: "topic",
                    label: "About",
                    value: f.topic ?? ANY,
                    options: withAny(
                      "Anything",
                      CASE_TOPICS.map((t) => ({
                        value: t,
                        label: CASE_TOPIC_LABEL[t],
                      })),
                    ),
                    onChange: pick("topic"),
                  },
                  {
                    key: "priority",
                    label: "Priority",
                    value: f.priority ?? ANY,
                    options: withAny(
                      "Any priority",
                      ["URGENT", "HIGH", "MEDIUM", "LOW"].map((p) => ({
                        value: p,
                        label: humanizeEnum(p),
                      })),
                    ),
                    onChange: pick("priority"),
                  },
                ]}
                onClear={clearFilters}
                canClear={!!list.q || activeFilterCount > 0}
              >
                <Button
                  variant="outline"
                  className="min-h-10 lg:hidden"
                  aria-expanded={filtersOpen}
                  aria-controls="support-more-filters"
                  onClick={() => setFiltersOpen(!filtersOpen)}
                >
                  More filters
                </Button>
              </FilterBar>
              <div id="support-more-filters" className={moreClass}>
                <FilterBar
                  selects={[
                    {
                      key: "status",
                      label: "Status",
                      value: f.status ?? ANY,
                      options: withAny(
                        "Any status",
                        INBOX_STATUSES.map((s) => ({
                          value: s,
                          label: humanizeEnum(s),
                        })),
                      ),
                      onChange: pick("status"),
                    },
                    {
                      key: "scope",
                      label: "Kind",
                      value: f.scope ?? ANY,
                      options: withAny("Session and platform", [
                        { value: "session", label: "Session" },
                        { value: "platform", label: "Platform" },
                      ]),
                      onChange: pick("scope"),
                    },
                  ]}
                >
                  <DateRangeMenu
                    direction="past"
                    zone={zone}
                    value={{ from: f.from ?? "", to: f.to ?? "" }}
                    onChange={(range) =>
                      list.setParams({
                        filters: {
                          from: range.from || null,
                          to: range.to || null,
                        },
                      })
                    }
                  />
                </FilterBar>
              </div>
            </div>

            {split && chosen ? (
              <div className="grid h-[calc(100dvh-22rem)] min-h-[520px] grid-cols-[minmax(300px,360px)_minmax(0,1fr)]">
                <div className="min-h-0 overflow-y-auto border-r border-border">
                  {caseList}
                </div>
                <div className="min-h-0 min-w-0">
                  <CasePane
                    key={chosen}
                    caseKey={chosen}
                    articles={articles}
                    helpArticles={helpArticles}
                  />
                </div>
              </div>
            ) : (
              caseList
            )}
          </Panel>
        </TabsContent>
      </Tabs>

      <StaffSupportComposeDialog
        open={composeOpen}
        onOpenChange={setComposeOpen}
      />
      {complaintOpen && (
        <RecordComplaintDialog open onOpenChange={setComplaintOpen} />
      )}
    </div>
  );
}
