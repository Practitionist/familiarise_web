"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  useCallback,
} from "react";
import { useSearchParams } from "next/navigation";
import { CalendarDays, CalendarX, List, Table2 } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSession } from "@/lib/auth-client";
import { resolveSponsoringOrgName } from "@/lib/labels/session-labels";
import type {
  AppointmentActionAdapter,
  AppointmentChatTarget,
} from "@/lib/appointments/adapter";
import { EmptyState } from "@/components/dashboard/DataCard";
import { Segmented } from "@/components/dashboard/Segmented";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  defaultSort,
  groupKeyOf,
  pageHolding,
  sortAppointments,
  type ListGroup,
  type ListSort,
} from "@/lib/appointments/list-view";
import {
  EXPERT_JOIN_WINDOW_MS,
  LEARNER_JOIN_WINDOW_MS,
} from "@/lib/appointments/occurrences";
import type {
  AppointmentBucket,
  AppointmentVM,
} from "@/lib/appointments/view-model";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import { cn } from "@/utils/tailwind";
import { replaceUrl } from "@/lib/navigation/history";
import { AppointmentCalendar } from "./AppointmentCalendar";
import { AppointmentList } from "./AppointmentList";
import { AppointmentSheet } from "./AppointmentSheet";
import { AppointmentTable } from "./AppointmentTable";
import { LazyAppointmentChatSheet } from "./LazyAppointmentChatSheet";
import {
  AppointmentsFilterBar,
  matchesTypeFilter,
  type DateRange,
  type TypeFilter,
} from "./AppointmentsFilterBar";
import {
  dateRangeBounds,
  type DateRangeDirection,
} from "@/components/dashboard/DateRangeMenu";

type TabValue = AppointmentBucket | "all";
type Viewer = "expert" | "learner";
type View = "list" | "table" | "calendar";

const VIEW_OPTIONS = [
  { value: "list", label: "List", icon: List },
  { value: "table", label: "Table", icon: Table2 },
  { value: "calendar", label: "Calendar", icon: CalendarDays },
] as const;

const PAGE_SIZES = [10, 20, 50];

const SORT_OPTIONS: Array<{ value: ListSort; label: string }> = [
  { value: "soonest", label: "Soonest first" },
  { value: "latest", label: "Latest first" },
  { value: "person", label: "Person, A to Z" },
  { value: "plan", label: "Plan, A to Z" },
];
/** Set from the table's headings; offered in the picker only while in use. */
const HEADING_SORTS: Array<{ value: ListSort; label: string }> = [
  { value: "type", label: "Type" },
  { value: "status", label: "Status" },
];

const GROUP_OPTIONS: Array<{ value: ListGroup; label: string }> = [
  { value: "day", label: "By day" },
  { value: "type", label: "By type" },
  { value: "person", label: "By person" },
];

/**
 * Per-viewer tabs. A row waiting on the other side (a request, or
 * a move the viewer proposed) has its own Waiting tab; the expert's other
 * pre-confirmation work lives in Requests and only appears under All.
 * "All" leads where it exists, matching the filter bar's "All types" chip.
 */
const TABS: Record<Viewer, Array<{ value: TabValue; label: string }>> = {
  learner: [
    { value: "upcoming", label: "Upcoming" },
    { value: "needsAction", label: "Needs you" },
    { value: "waiting", label: "Waiting on expert" },
    { value: "past", label: "Past" },
    { value: "cancelled", label: "Cancelled" },
  ],
  expert: [
    { value: "all", label: "All" },
    { value: "upcoming", label: "Upcoming" },
    { value: "needsAction", label: "Needs you" },
    { value: "waiting", label: "Waiting on learner" },
    { value: "past", label: "Past" },
    { value: "cancelled", label: "Cancelled" },
  ],
};

type EmptyCopy = { title: string; description: string };

/** Each tab's empty state, worded for the learner or the expert. */
const EMPTY_COPY: Record<TabValue, Record<Viewer, EmptyCopy>> = {
  upcoming: {
    learner: {
      title: "No upcoming appointments",
      description: "Sessions you book will show up here.",
    },
    expert: {
      title: "No upcoming sessions",
      description: "Sessions learners book with you will show up here.",
    },
  },
  needsAction: {
    learner: {
      title: "Nothing needs you",
      description: "Payments and scheduling tasks will collect here.",
    },
    expert: {
      title: "Nothing needs you",
      description:
        "Confirmed bookings that still need scheduling collect here. New requests live in Requests.",
    },
  },
  waiting: {
    learner: {
      title: "Nothing waiting on an expert",
      description: "Requests you send stay here until the expert answers.",
    },
    expert: {
      title: "Nothing waiting on a learner",
      description:
        "A new time you propose waits here until the learner answers.",
    },
  },
  inRequests: {
    learner: {
      title: "No requests",
      description: "Requests you send stay here until the expert answers.",
    },
    expert: {
      title: "No requests",
      description: "Requests waiting on you live in Requests.",
    },
  },
  past: {
    learner: {
      title: "No past appointments",
      description: "Sessions you have attended will appear here.",
    },
    expert: {
      title: "No past sessions",
      description: "Sessions you have delivered will appear here.",
    },
  },
  cancelled: {
    learner: {
      title: "No cancelled appointments",
      description:
        "Bookings that ended without their session, and why, will appear here.",
    },
    expert: {
      title: "No cancelled sessions",
      description:
        "Bookings that ended without their session, and why, will appear here.",
    },
  },
  all: {
    learner: {
      title: "No appointments found",
      description:
        "Try clearing the filters, or book a session to get started.",
    },
    expert: {
      title: "No sessions found",
      description: "Try clearing the filters.",
    },
  },
};

/** The learner's empty states as an operator reads them: about the learner, not to them. */
const OPERATOR_LEARNER_EMPTY_COPY: Partial<Record<TabValue, EmptyCopy>> = {
  upcoming: {
    title: "No upcoming appointments",
    description: "Sessions they book will show up here.",
  },
  waiting: {
    title: "Nothing waiting on an expert",
    description: "Requests they send stay here until the expert answers.",
  },
  inRequests: {
    title: "No requests",
    description: "Requests they send stay here until the expert answers.",
  },
  past: {
    title: "No past appointments",
    description: "Sessions they have attended will appear here.",
  },
  all: {
    title: "No appointments found",
    description: "Try clearing the filters.",
  },
};

function emptyCopyOf(
  value: TabValue,
  viewer: Viewer,
  operatorView: boolean,
): EmptyCopy {
  const operatorCopy =
    operatorView && viewer === "learner"
      ? OPERATOR_LEARNER_EMPTY_COPY[value]
      : undefined;
  return operatorCopy ?? EMPTY_COPY[value][viewer];
}

/** `?tab=` → a tab this viewer has; legacy values land somewhere sensible. */
function resolveTab(param: string | null, viewer: Viewer): TabValue {
  const tabs = TABS[viewer];
  const known = tabs.find((t) => t.value === param);
  if (known) return known.value;
  // Old BookingHistoryTab deep-links: the learner has no All tab now.
  if (param === "history" || param === "all") {
    return viewer === "expert" ? "all" : "past";
  }
  return "upcoming";
}

/**
 * Mirror a param into the address bar without a soft navigation (same
 * approach as UrlTabs): a shareable URL, no RSC refetch, no history entry.
 */
function replaceQueryParam(name: string, value: string) {
  const url = new URL(window.location.href);
  url.searchParams.set(name, value);
  const target = url.pathname + url.search + url.hash;
  const current =
    window.location.pathname + window.location.search + window.location.hash;
  if (target !== current) {
    replaceUrl(target);
  }
}

/** Date presets look forward on the to-do tabs and back on the done ones. */
function dateDirectionOf(tab: TabValue, view: View): DateRangeDirection {
  if (view === "calendar" || tab === "all") return "any";
  return tab === "past" || tab === "cancelled" ? "past" : "future";
}

function ListPicker<T extends string>({
  label,
  value,
  options,
  onChange,
  className,
}: Readonly<{
  label: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
  className?: string;
}>) {
  return (
    <div className={cn("flex items-center gap-2", className)}>
      <span className="text-sm text-muted-foreground" aria-hidden>
        {label}
      </span>
      <Select value={value} onValueChange={(next) => onChange(next as T)}>
        <SelectTrigger
          aria-label={label}
          className="h-9 w-[150px] text-sm max-sm:h-10"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

interface AppointmentsShellProps {
  vms: AppointmentVM[];
  adapter: AppointmentActionAdapter;
  /** From the RSC page's session, so the server render and the hydrating
   *  client format every time from one zone (hydration #418). */
  viewerZone: ViewerZone;
  orgFilterSlot?: ReactNode;
  /** Side-query error/retry banners (expert trials/unscheduled). */
  notices?: ReactNode;
  /** Row id (VM id) to flash + scroll to (expert ?highlight= deep-link). */
  highlightedId?: string | null;
  /** Expert Requests URL — "In Requests" chips on pre-confirmation rows. */
  requestsHref?: string;
  /** Under the bucket tabs: the expert's window notice + "Load older". */
  footer?: ReactNode;
  /** A compact strip above the tabs (the learner's alerts). */
  alerts?: ReactNode;
  /** An operator reading a learner's list: empty states speak about them, not to them. */
  operatorView?: boolean;
}

export function AppointmentsShell({
  vms,
  adapter,
  viewerZone,
  orgFilterSlot,
  notices,
  highlightedId = null,
  requestsHref,
  footer,
  alerts,
  operatorView = false,
}: AppointmentsShellProps) {
  const searchParams = useSearchParams();
  const { data: session } = useSession();
  const viewer: Viewer = adapter.role === "expert" ? "expert" : "learner";
  const tabs = TABS[viewer];

  // #1527 — tab and view live in the URL (?tab=, ?view=); they were read once.
  // A local pick applies instantly; an external URL change wins over it.
  const requestedTab = searchParams?.get("tab") ?? null;
  const requestedView = searchParams?.get("view") ?? null;
  const [localTab, setLocalTab] = useState<TabValue | null>(null);
  const [localView, setLocalView] = useState<View | null>(null);
  useEffect(() => {
    setLocalTab(null);
  }, [requestedTab]);
  useEffect(() => {
    setLocalView(null);
  }, [requestedView]);
  const tab = localTab ?? resolveTab(requestedTab, viewer);
  // Legacy learner ?tab=calendar deep-links land on the calendar view.
  const urlView: View =
    requestedTab === "calendar"
      ? "calendar"
      : (VIEW_OPTIONS.find((o) => o.value === requestedView)?.value ?? "list");
  const view = localView ?? urlView;
  const setTab = useCallback(
    (value: string) => {
      const next = resolveTab(value, viewer);
      setLocalTab(next);
      replaceQueryParam("tab", next);
    },
    [viewer],
  );
  const setView = useCallback((value: View) => {
    setLocalView(value);
    replaceQueryParam("view", value);
  }, []);
  const [sheetVm, setSheetVm] = useState<AppointmentVM | null>(null);
  const [chatTarget, setChatTarget] = useState<AppointmentChatTarget | null>(
    null,
  );
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("ALL");
  const [search, setSearch] = useState("");
  const [dateRange, setDateRange] = useState<DateRange>({ from: "", to: "" });
  const [flashId, setFlashId] = useState<string | null>(null);
  const rowRefs = useRef<Map<string, HTMLElement>>(new Map());
  // Null follows the tab's own default; picking a tab returns to it.
  const [pickedSort, setPickedSort] = useState<ListSort | null>(null);
  const [group, setGroup] = useState<ListGroup>("day");
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
  useEffect(() => {
    setPickedSort(null);
  }, [tab]);
  const sort = pickedSort ?? defaultSort(tab);
  // The table view also renders rows for narrow screens: keep whichever is shown.
  const registerRowRef = useCallback((id: string, el: HTMLElement | null) => {
    if (!el) rowRefs.current.delete(id);
    else if (el.offsetParent) rowRefs.current.set(id, el);
  }, []);

  // A highlighted row flashes and scrolls into view once its page is open.
  useEffect(() => {
    if (!flashId) return;
    const scrollTimer = setTimeout(() => {
      rowRefs.current
        .get(flashId)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 150);
    const clearTimer = setTimeout(() => setFlashId(null), 3000);
    return () => {
      clearTimeout(scrollTimer);
      clearTimeout(clearTimer);
    };
  }, [flashId]);

  const orgMemberships = session?.user?.organizationMemberships ?? [];
  const resolveSponsoredLabel = (orgId: string | null) =>
    resolveSponsoringOrgName(orgId, orgMemberships);

  // Type/search/date filters apply to every tab (counts included) so the tab
  // numbers always describe what the user would see on click.
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    // Range ends are calendar days in the zone the list groups by.
    const { fromMs, toMs } = dateRangeBounds(dateRange, viewerZone.zone);
    return vms.filter((vm) => {
      if (!matchesTypeFilter(vm.kind, typeFilter)) return false;
      if (
        q &&
        !vm.title.toLowerCase().includes(q) &&
        !vm.counterpart.name.toLowerCase().includes(q)
      ) {
        return false;
      }
      if (fromMs !== null || toMs !== null) {
        const t = vm.nextAt?.getTime();
        if (t === undefined) return false;
        if (fromMs !== null && t < fromMs) return false;
        if (toMs !== null && t > toMs) return false;
      }
      return true;
    });
  }, [vms, typeFilter, search, dateRange, viewerZone.zone]);

  const byBucket = useMemo(() => {
    const map: Record<AppointmentBucket, AppointmentVM[]> = {
      upcoming: [],
      needsAction: [],
      waiting: [],
      inRequests: [],
      past: [],
      cancelled: [],
    };
    for (const vm of filtered) map[vm.bucket].push(vm);
    return map;
  }, [filtered]);

  const countOf = (value: TabValue) =>
    value === "all" ? filtered.length : byBucket[value].length;

  const rows = tab === "all" ? filtered : byBucket[tab];
  const sortedFor = (grouping: ListGroup | null) =>
    sortAppointments(rows, {
      bucket: tab,
      sort,
      group: grouping,
      role: viewer,
      zone: viewerZone.zone,
      now: new Date(),
    });
  // The table is one flat run; the list keeps each group together.
  const ordered = sortedFor(view === "table" ? null : group);

  // Any change to what is listed starts again at the first page.
  const listKey = JSON.stringify([
    tab,
    typeFilter,
    search,
    dateRange,
    sort,
    group,
    view,
    pageSize,
  ]);
  const [paging, setPaging] = useState({ key: listKey, page: 1 });
  if (paging.key !== listKey) setPaging({ key: listKey, page: 1 });
  const pageCount = Math.max(1, Math.ceil(ordered.length / pageSize));
  const page = paging.key === listKey ? Math.min(paging.page, pageCount) : 1;
  const setPage = (next: number) => setPaging({ key: listKey, page: next });
  const pageRows = ordered.slice((page - 1) * pageSize, page * pageSize);
  const groupCounts = new Map<string, number>();
  for (const vm of ordered) {
    const key = groupKeyOf(vm, group, viewerZone.zone);
    groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
  }

  // A ?highlight= link opens the tab and the page that hold its row, once.
  const shownHighlight = useRef<string | null>(null);
  useEffect(() => {
    if (!highlightedId || shownHighlight.current === highlightedId) return;
    const target = vms.find((vm) => vm.id === highlightedId);
    if (!target) return;
    const onPage = pageHolding(ordered, highlightedId, pageSize);
    if (onPage === null) {
      const own = tabs.find((t) => t.value === target.bucket)?.value;
      const next = own ?? (viewer === "expert" ? "all" : null);
      if (next && next !== tab) setLocalTab(next);
      return;
    }
    shownHighlight.current = highlightedId;
    setPaging({ key: listKey, page: onPage });
    setFlashId(highlightedId);
  }, [highlightedId, vms, ordered, pageSize, listKey, tab, tabs, viewer]);

  // Row or calendar click → the summary Sheet. Track by id so the sheet
  // re-renders fresh data after a mutation invalidates the list query.
  const openVm = (vm: AppointmentVM) => setSheetVm(vm);
  const activeSheetVm = sheetVm
    ? (vms.find((vm) => vm.id === sheetVm.id) ?? null)
    : null;
  const joinWindowMs =
    adapter.role === "expert" ? EXPERT_JOIN_WINDOW_MS : LEARNER_JOIN_WINDOW_MS;

  return (
    <div className="space-y-5">
      {alerts}

      <Tabs value={tab} onValueChange={setTab}>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <TabsList
            className={cn(
              "flex-wrap h-auto justify-start",
              view === "calendar" && "opacity-60",
            )}
          >
            {tabs.map(({ value, label }) => {
              const count = countOf(value);
              // Work waiting on the viewer stands out; an empty tab recedes.
              const urgent = value === "needsAction" && count > 0;
              return (
                <TabsTrigger
                  key={value}
                  value={value}
                  className={cn(
                    "gap-1.5 max-sm:min-h-10",
                    // The calendar already dims the whole list.
                    view !== "calendar" &&
                      count === 0 &&
                      value !== tab &&
                      "opacity-60",
                  )}
                >
                  {label}
                  <span
                    className={cn(
                      "text-xs tabular-nums",
                      urgent
                        ? "font-bold text-destructive"
                        : "text-muted-foreground",
                    )}
                  >
                    {count}
                  </span>
                </TabsTrigger>
              );
            })}
          </TabsList>

          <Segmented
            label="View"
            value={view}
            options={VIEW_OPTIONS}
            onChange={setView}
          />
        </div>

        <div className="mt-4">
          <AppointmentsFilterBar
            typeFilter={typeFilter}
            onTypeChange={setTypeFilter}
            search={search}
            onSearchChange={setSearch}
            dateRange={dateRange}
            onDateRangeChange={setDateRange}
            zone={viewerZone.zone}
            dateDirection={dateDirectionOf(tab, view)}
            orgFilterSlot={
              <div className="flex flex-wrap items-center justify-end gap-3">
                {orgFilterSlot}
                {view === "list" && (
                  <ListPicker
                    label="Group"
                    value={group}
                    options={GROUP_OPTIONS}
                    onChange={setGroup}
                  />
                )}
                {view !== "calendar" && (
                  // The table sorts by its headings; below lg it shows rows.
                  <ListPicker
                    label="Sort"
                    value={sort}
                    options={[
                      ...SORT_OPTIONS,
                      ...HEADING_SORTS.filter((o) => o.value === sort),
                    ]}
                    onChange={setPickedSort}
                    className={cn(view === "table" && "lg:hidden")}
                  />
                )}
              </div>
            }
          />
        </div>

        {notices && <div className="mt-4">{notices}</div>}
        {footer}

        {view === "calendar" ? (
          <div className="mt-4">
            <AppointmentCalendar vms={filtered} onSelect={openVm} />
          </div>
        ) : (
          <TabsContent value={tab} className="mt-4 space-y-4">
            {ordered.length === 0 ? (
              <EmptyState
                icon={CalendarX}
                title={emptyCopyOf(tab, viewer, operatorView).title}
                description={emptyCopyOf(tab, viewer, operatorView).description}
              />
            ) : (
              <>
                {view === "table" && (
                  <div className="hidden lg:block">
                    <AppointmentTable
                      vms={pageRows}
                      sort={sort}
                      onSortChange={setPickedSort}
                      adapter={adapter}
                      viewerZone={viewerZone}
                      resolveSponsoredLabel={resolveSponsoredLabel}
                      onOpen={openVm}
                      highlightedId={flashId}
                      registerRowRef={registerRowRef}
                      requestsHref={requestsHref}
                    />
                  </div>
                )}
                <div className={cn(view === "table" && "lg:hidden")}>
                  <AppointmentList
                    vms={pageRows}
                    group={group}
                    groupCounts={groupCounts}
                    requestsHref={requestsHref}
                    adapter={adapter}
                    viewerZone={viewerZone}
                    resolveSponsoredLabel={resolveSponsoredLabel}
                    onOpen={openVm}
                    highlightedId={flashId}
                    registerRowRef={registerRowRef}
                  />
                </div>
                <TablePagination
                  page={page}
                  pageSize={pageSize}
                  total={ordered.length}
                  onPageChange={setPage}
                  pageSizeOptions={PAGE_SIZES}
                  onPageSizeChange={setPageSize}
                />
              </>
            )}
          </TabsContent>
        )}
      </Tabs>

      <AppointmentSheet
        vm={activeSheetVm}
        onOpenChange={(open) => !open && setSheetVm(null)}
        adapter={adapter}
        sponsoredLabel={
          activeSheetVm
            ? resolveSponsoredLabel(activeSheetVm.organizationId)
            : null
        }
        joinWindowMs={joinWindowMs}
        onOpenChat={(target) => {
          // One sheet at a time: the quick view closes as the chat opens.
          setSheetVm(null);
          setChatTarget(target);
        }}
      />
      <LazyAppointmentChatSheet
        target={chatTarget}
        onClose={() => setChatTarget(null)}
      />

      {adapter.renderDialogs()}
    </div>
  );
}
