"use client";

import Link from "next/link";
import { useSearchParams, useSelectedLayoutSegment } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { Plus, SlidersHorizontal } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { DateRangeMenu } from "@/components/dashboard/DateRangeMenu";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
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
import { humanizeEnum } from "@/lib/ui/tone";
import { inboxCountsResponseSchema } from "@/schemas/backoffice/support-inbox";
import { cn } from "@/utils/tailwind";

import { CaseList } from "./CaseList";
import { RecordComplaintDialog } from "./RecordComplaintDialog";
import { StaffSupportComposeDialog } from "./StaffSupportComposeDialog";
import styles from "./support-layout.module.css";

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

export function SupportInboxShell({
  children,
}: Readonly<{ children: ReactNode }>) {
  const caseKey = useSelectedLayoutSegment();
  const list = useListParams({ filterKeys: INBOX_FILTER_KEYS });
  const { basePath } = useBackofficeCapability();
  const search = useSearchParams().toString();
  const listQuery = search ? `?${search}` : "";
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

  return (
    <div
      className={cn(styles.inbox, "space-y-3")}
      data-case-open={Boolean(caseKey)}
    >
      <PageHeader
        title="Support inbox"
        className={cn(styles.header, "mb-0")}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setComplaintOpen(true)}
            >
              Record a complaint
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setComposeOpen(true)}
            >
              <Plus className="mr-1 h-4 w-4" /> New outbound request
            </Button>
          </div>
        }
      />
      <div ref={tools} className={cn(styles.browseTools, "space-y-3")}>
        <div className="flex flex-wrap items-center gap-2">
          <Tabs
            value={view}
            onValueChange={(next) => setView(viewOf(next))}
            className="min-w-0"
          >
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
          </Tabs>
          {chips.map((chip) => (
            <Button
              key={chip}
              size="sm"
              variant={chip === view ? "secondary" : "outline"}
              className="h-8 rounded-full"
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
        <FilterBar
          key={searchReset}
          search={{
            label: "Search cases",
            placeholder: "Name, email, phone, reference or payment ID",
            value: list.q,
            onChange: list.setQ,
          }}
          onClear={clearFilters}
          canClear={!!list.q || activeFilterCount > 0}
        >
          <Button
            size="sm"
            variant="outline"
            className={cn(styles.filterToggle, "h-9")}
            aria-expanded={filtersOpen}
            aria-controls="support-inbox-filters"
            onClick={() => setFiltersOpen(!filtersOpen)}
          >
            <SlidersHorizontal className="mr-1.5 h-4 w-4" aria-hidden />
            Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ""}
          </Button>
        </FilterBar>
        <div
          id="support-inbox-filters"
          className={styles.filters}
          data-expanded={filtersOpen}
        >
          <FilterBar
            selects={[
              {
                key: "sort",
                label: "Sort",
                value:
                  f.sort ??
                  (view === "needs-reply" || view === "sla-at-risk"
                    ? "sla"
                    : "activity"),
                options: [
                  { value: "activity", label: "Latest activity" },
                  { value: "sla", label: "Nearest deadline" },
                ],
                onChange: pick("sort"),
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
              {
                key: "topic",
                label: "Category",
                value: f.topic ?? ANY,
                options: withAny(
                  "Any category",
                  CASE_TOPICS.map((t) => ({
                    value: t,
                    label: CASE_TOPIC_LABEL[t],
                  })),
                ),
                onChange: pick("topic"),
              },
            ]}
          >
            <DateRangeMenu
              direction="past"
              zone={zone}
              value={{ from: f.from ?? "", to: f.to ?? "" }}
              onChange={(range) =>
                list.setParams({
                  filters: { from: range.from || null, to: range.to || null },
                })
              }
            />
          </FilterBar>
        </div>
      </div>

      <div className={styles.layout}>
        <div className={styles.caseList}>
          <CaseList
            activeKey={caseKey}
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
        </div>
        <div className={styles.reader}>
          {caseKey && (
            <Link
              href={`${basePath}/support${listQuery}`}
              className={cn(
                styles.backLink,
                "mb-3 inline-block text-sm text-muted-foreground underline-offset-4 hover:underline",
              )}
            >
              ← All cases
            </Link>
          )}
          {children}
        </div>
      </div>

      <StaffSupportComposeDialog
        open={composeOpen}
        onOpenChange={setComposeOpen}
      />
      <RecordComplaintDialog
        open={complaintOpen}
        onOpenChange={setComplaintOpen}
      />
    </div>
  );
}
