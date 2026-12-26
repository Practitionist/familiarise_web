"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { APPOINTMENT_COLUMNS } from "@/components/dashboard/backoffice/appointments/appointment-columns";
import {
  NeedsDecisionTab,
  useNeedsDecisionCount,
} from "@/components/dashboard/backoffice/appointments/NeedsDecisionTab";
import {
  ALL_STATUSES,
  ALL_TYPES,
  APPOINTMENTS_PAGE_SIZE,
  useAppointmentsList,
  type AppointmentTab,
} from "@/components/dashboard/backoffice/appointments/useAppointmentsList";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { DateRangeInputs } from "@/components/dashboard/backoffice/DateRangeInputs";
import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import {
  RecordingsPage,
  type OrphanFiles,
} from "@/components/dashboard/backoffice/recordings/RecordingsPage";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { TYPE_OPTIONS } from "@/components/dashboard/shared/staff-appointment-status";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { ResponsiveTable } from "@/components/ui/responsive-table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { listViewKey, useListKeyboardNav } from "@/hooks/useListKeyboardNav";
import type {
  StaffAppointment,
  StaffAppointmentsPayload,
  StaffAppointmentTab,
} from "@/lib/data/staff-appointments-schema";

import { AwaitingPaymentPanel } from "./AwaitingPaymentPanel";

const TAB_LABEL: Record<AppointmentTab, string> = {
  recordings: "Recordings",
  upcoming: "Upcoming",
  "needs-decision": "Needs decision",
  today: "Today",
  past: "Past",
  cancelled: "Cancelled",
  all: "All",
  "awaiting-payment": "Awaiting payment",
};

const STATUS_OPTIONS = [
  { value: ALL_STATUSES, label: "All statuses" },
  { value: "requested", label: "Requested" },
  { value: "awaiting-payment", label: "Awaiting payment" },
  { value: "scheduled", label: "Scheduled" },
  { value: "completed", label: "Completed" },
  { value: "cancelled", label: "Cancelled" },
  { value: "declined", label: "Declined or expired" },
];

/** Each tab's order of When until the operator picks one. */
const TAB_ORDER: Record<StaffAppointmentTab, "asc" | "desc"> = {
  upcoming: "asc",
  today: "asc",
  past: "desc",
  cancelled: "desc",
  all: "desc",
};

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next booking" },
  { keys: "k", does: "Previous booking" },
  { keys: "Enter", does: "Open the booking" },
  { keys: "?", does: "Show this list" },
];

type AppointmentsList = ReturnType<typeof useAppointmentsList>;

/** The tabs this viewer may open; the decision queue and recordings need their own permission. */
function visibleTabs(
  canDecide: boolean,
  hasRecordings: boolean,
): AppointmentTab[] {
  const tabs: AppointmentTab[] = [
    "upcoming",
    "needs-decision",
    "today",
    "past",
    "cancelled",
    "all",
    "awaiting-payment",
    "recordings",
  ];
  return tabs.filter(
    (tab) =>
      (canDecide || tab !== "needs-decision") &&
      (hasRecordings || tab !== "recordings"),
  );
}

/** A tab's count: the bookings read answers its own five, the decision queue its own. */
function tabCount(
  tab: AppointmentTab,
  counts: StaffAppointmentsPayload["counts"] | undefined,
  needsDecision: number | undefined,
): number | undefined {
  if (tab === "needs-decision") return needsDecision;
  if (tab === "awaiting-payment" || tab === "recordings") return undefined;
  return counts?.[tab];
}

/** One booking tab's table: filters above, a row per booking, each opening its own page. */
function BookingsTable({
  appointments,
  bookingTab,
}: Readonly<{
  appointments: AppointmentsList;
  bookingTab: StaffAppointmentTab;
}>) {
  const router = useRouter();
  const { list, query, rows, day, type, status, filtered, bookingHref, clear } =
    appointments;
  const [cursor, setCursor] = useState(-1);
  const [helpOpen, setHelpOpen] = useState(false);
  const { data, isPlaceholderData, isPending, isError, refetch } = query;

  // Only a page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    list.page,
    list.setPage,
    isPlaceholderData ? undefined : data?.pagination.total,
    APPOINTMENTS_PAGE_SIZE,
  );

  const index = Math.min(cursor, rows.length - 1);
  useListKeyboardNav({
    count: rows.length,
    index,
    onMove: setCursor,
    onOpen: (at) => router.push(bookingHref(rows[at].id)),
    keys: { "?": () => setHelpOpen(true) },
    resetKey: `${bookingTab}|${listViewKey(list)}`,
  });
  const cursorRow = index >= 0 ? rows[index] : undefined;
  const reset = () => {
    setCursor(-1);
    clear();
  };

  return (
    <div className="space-y-4">
      <ResponsiveTable<StaffAppointment>
        toolbar={
          <FilterBar
            search={{
              label: "Search appointments",
              placeholder: "Name, email, booking ID, pay_ or order_ ID",
              value: list.q,
              onChange: appointments.setSearch,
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
                    value === ALL_STATUSES ? null : value,
                  ),
              },
              {
                key: "type",
                label: "Type",
                value: type,
                options: TYPE_OPTIONS,
                onChange: (value) =>
                  list.setFilter("type", value === ALL_TYPES ? null : value),
              },
            ]}
            canClear={filtered}
            onClear={reset}
          >
            <DateRangeInputs
              value={day}
              onChange={(side, value) => list.setFilter(side, value)}
            />
          </FilterBar>
        }
        columns={APPOINTMENT_COLUMNS}
        rows={rows}
        getRowId={(appointment) => appointment.id}
        getRowHref={(appointment) => bookingHref(appointment.id)}
        currentRowId={cursorRow?.id ?? null}
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        sort={{ key: "when", dir: appointments.sort ?? TAB_ORDER[bookingTab] }}
        onSortChange={(next) => list.setSort(next)}
        empty={
          filtered ? (
            <NoResults onClear={reset} />
          ) : (
            <EmptyState title="No bookings here" />
          )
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

/**
 * Every booking on the platform as a table, by tab: the booking views, the
 * sessions waiting on a decision and the approved bookings not yet paid. Tab,
 * filters, search, order and page live in the URL.
 */
export function OperatorAppointmentsClient({
  recordings,
}: Readonly<{
  /** The recordings tab's facts; absent for a viewer who may not read them. */
  recordings?: { orphanFiles: OrphanFiles; canDeleteOrphans: boolean };
}>) {
  const router = useRouter();
  const { can } = useBackofficeCapability();
  const appointments = useAppointmentsList();
  const { tab, bookingTab, query, bookingHref } = appointments;
  const canDecide = can("classSeries.support");
  const needsDecision = useNeedsDecisionCount(canDecide);
  // Counts come only from this filter's own answer, never the last filter's.
  const counts = query.isPlaceholderData ? undefined : query.data?.counts;
  const tabs = visibleTabs(canDecide, Boolean(recordings));
  const shown = tabs.includes(tab) ? tab : "upcoming";
  // A tab the viewer may not open falls back to Upcoming, which the list read already answers.
  const listedTab = shown === tab ? bookingTab : "upcoming";

  return (
    <div className="space-y-6">
      <PageHeader
        title="Appointments"
        description="Every booking on Familiarise."
      />
      <Tabs value={shown} onValueChange={appointments.setTab}>
        <TabsList aria-label="Views" className="h-auto flex-wrap">
          {tabs.map((key) => {
            const count = tabCount(key, counts, needsDecision);
            return (
              <TabsTrigger key={key} value={key}>
                {TAB_LABEL[key]}
                {count !== undefined && (
                  <span className="ml-1.5 tabular-nums text-muted-foreground">
                    {count}
                  </span>
                )}
              </TabsTrigger>
            );
          })}
        </TabsList>
        <TabsContent value={shown} className="mt-4">
          {shown === "needs-decision" && (
            <NeedsDecisionTab bookingHref={bookingHref} />
          )}
          {shown === "awaiting-payment" && (
            <AwaitingPaymentPanel
              onOpenBooking={(id) => router.push(bookingHref(id))}
            />
          )}
          {shown === "recordings" && recordings && (
            <RecordingsPage {...recordings} />
          )}
          {listedTab && (
            <BookingsTable appointments={appointments} bookingTab={listedTab} />
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
