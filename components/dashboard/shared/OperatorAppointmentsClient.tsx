"use client";

import { useState, useEffect, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { Label } from "@/components/ui/label";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Stat, StatRow } from "@/components/dashboard/Stat";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { humanizeEnum } from "@/lib/ui/tone";
import { bookingStatus } from "@/lib/appointments/booking-status";
import { gatewayLabel } from "@/lib/labels/money-labels";
import { paymentStatusBadge } from "@/lib/labels/session-labels";
import { AwaitingPaymentPanel } from "./AwaitingPaymentPanel";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Calendar,
  Clock,
  AlertTriangle,
  CheckCircle2,
  Video,
  Monitor,
  BookOpen,
  RefreshCw,
  Loader2,
  Sparkles,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useListParams } from "@/hooks/useListParams";
import { AppointmentTimeline } from "./AppointmentTimeline";
import { OperatorTime } from "@/lib/time/operator-time";
import {
  staffAppointmentsPayloadSchema,
  type StaffAppointment,
  type StaffAppointmentsPayload,
} from "@/lib/data/staff-appointments-schema";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

type Appointment = StaffAppointment;

/** The row's lowercase wire label as the `AppointmentsType` value: "subscription" is MENTORSHIP. */
export function appointmentTypeOf(type: string): string {
  return type === "subscription" ? "MENTORSHIP" : type.toUpperCase();
}

const getTypeIcon = (type: string) => {
  switch (type.toLowerCase()) {
    case "consultation":
      return Video;
    case "subscription":
      return Clock;
    case "webinar":
      return Monitor;
    case "class":
      return BookOpen;
    case "trial":
      return Sparkles;
    default:
      return Calendar;
  }
};

/** The row's one status: a 1:1 by its booking words, a webinar or class as an event. */
export function staffStatus(appointment: StaffAppointment) {
  const { label, tone } = staffBookingStatus(appointment);
  return { label, tone };
}

/** The drawer's line under the badge, such as the sessions waiting on a decision. */
export function staffStatusLine(appointment: StaffAppointment): string {
  return staffBookingStatus(appointment).line;
}

function staffBookingStatus(appointment: StaffAppointment) {
  return bookingStatus(
    {
      kind: appointmentTypeOf(appointment.type),
      status: appointment.status.toUpperCase(),
      source: appointment.bookingSource,
      paid: appointment.payment?.status === "SUCCEEDED",
      // A lapsed hold reads Cancelled only on evidence: its payment expired or failed.
      payLapsed:
        appointment.payment?.status === "EXPIRED" ||
        appointment.payment?.status === "FAILED",
      payDeadline:
        appointment.payment?.status === "PENDING"
          ? appointment.payment.expiresAt
          : undefined,
      eventView: true,
      parkedSessions: appointment.parkedSessions,
      planEnded: appointment.planEnded,
      reschedule: appointment.reschedule
        ? {
            by:
              appointment.reschedule.initiatorRole === "CONSULTANT"
                ? "CONSULTANT"
                : "REQUESTER",
            proposedStartsAt: null,
            originalStartsAt: null,
            expiresAt: appointment.reschedule.expiresAt,
          }
        : null,
    },
    "STAFF",
  );
}

const TABS = [
  "all",
  "issue",
  "awaiting-payment",
  "scheduled",
  "completed",
] as const;

const formatCurrency = (amount: number, currency: string = "INR") => {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: currency,
    maximumFractionDigits: 0,
  }).format(amount / 100);
};

// #890 — defaults MUST match the server prefetch's queryKey in page.tsx so the
// initial (unfiltered, page 1) view hydrates from the dehydrated cache without
// a fetch waterfall. Filtered/paged views fall back to a client fetch.
const DEFAULT_TYPE = "all";
const DEFAULT_TAB = "all";
export const TYPE_OPTIONS = [
  { value: "all", label: "All Types" },
  { value: "consultation", label: "Consultation" },
  { value: "subscription", label: "Subscription" },
  { value: "trial", label: "Trial" },
  { value: "webinar", label: "Webinar" },
  { value: "class", label: "Class" },
];
const TYPE_FILTERS = new Set(TYPE_OPTIONS.map((option) => option.value));

type ListArgs = { page: number; type: string; status: string; search: string };

// The query key is structural; the page's server prefetch uses the default object.
function appointmentsKey(args: ListArgs) {
  return ["staff-appointments", args] as const;
}

async function fetchAppointments(
  args: ListArgs,
): Promise<StaffAppointmentsPayload> {
  const params = new URLSearchParams();
  params.set("page", args.page.toString());
  if (args.type !== "all") params.set("type", appointmentTypeOf(args.type));
  if (args.status !== "all") params.set("status", args.status);
  if (args.search) params.set("search", args.search);
  const response = await fetch(`/api/staff/appointments?${params}`);
  if (!response.ok) throw new Error("Failed to fetch appointments");
  return staffAppointmentsPayloadSchema.parse(await response.json());
}

export function OperatorAppointmentsClient({
  beforeContent,
  renderOps,
}: Readonly<{
  /** Drawn above the list; `openBooking` opens one booking's drawer. */
  beforeContent?: (openBooking: (appointmentId: string) => void) => ReactNode;
  renderOps?: (appointmentId: string) => ReactNode;
}>) {
  const { toast } = useToast();
  // Page, type, tab and search live in the URL, so reload and Back keep a
  // triager's place.
  const list = useListParams({ filterKeys: ["tab", "type", "open"] });
  const { page, setParams } = list;
  // #1527 — a support case's booking card lands here as `?open=<id>`: search
  // for it on All, then open it. Consumed into `q` below.
  const linkedOpen = list.filters.open;
  const search = linkedOpen ?? list.q;
  const urlTab = list.filters.tab ?? DEFAULT_TAB;
  const activeTab =
    !linkedOpen && (TABS as readonly string[]).includes(urlTab)
      ? urlTab
      : DEFAULT_TAB;
  const urlType = list.filters.type ?? DEFAULT_TYPE;
  const typeFilter = TYPE_FILTERS.has(urlType) ? urlType : DEFAULT_TYPE;
  const setActiveTab = (next: string) =>
    list.setFilter("tab", next === DEFAULT_TAB ? null : next);
  const setTypeFilter = (next: string) =>
    list.setFilter("type", next === DEFAULT_TYPE ? null : next);

  // A booking to open: found on the list's page, or read on its own by id.
  const [pendingOpenId, setPendingOpenId] = useState<string | null>(linkedOpen);
  useEffect(() => {
    if (linkedOpen) {
      setParams({ q: linkedOpen, filters: { tab: null, open: null } });
    }
  }, [linkedOpen, setParams]);
  const [selectedAppointment, setSelectedAppointment] =
    useState<Appointment | null>(null);

  const listArgs: ListArgs = {
    page,
    type: typeFilter,
    status: activeTab,
    search,
  };
  const {
    data,
    isLoading,
    isFetching,
    isError,
    isPlaceholderData,
    refetch,
    error,
  } = useQuery<StaffAppointmentsPayload>({
    queryKey: appointmentsKey(listArgs),
    // Tab, type, page and search all live in the key, so each combination is
    // its own query.
    placeholderData: keepPreviousData,
    queryFn: () => fetchAppointments(listArgs),
    refetchOnWindowFocus: false,
    // The Awaiting payment tab reads its own source (approval payments).
    enabled: activeTab !== "awaiting-payment",
  });
  // Opening a booking from the queue or Awaiting payment leaves the list's
  // q/tab/type alone: the booking is read by id beside it.
  const linkedArgs: ListArgs = {
    page: 1,
    type: DEFAULT_TYPE,
    status: DEFAULT_TAB,
    search: pendingOpenId ?? "",
  };
  const linked = useQuery<StaffAppointmentsPayload>({
    queryKey: appointmentsKey(linkedArgs),
    queryFn: () => fetchAppointments(linkedArgs),
    refetchOnWindowFocus: false,
    enabled: pendingOpenId !== null,
  });

  useEffect(() => {
    if (error) {
      console.error("Error fetching appointments:", error);
      toast({
        title: "Couldn't load bookings",
        description: "Failed to load appointments",
        variant: "destructive",
      });
    }
  }, [error, toast]);

  // The linked read fails out of sight of the list, so it says so twice: a toast and a retry above the list.
  const linkedError = pendingOpenId !== null ? linked.error : null;
  useEffect(() => {
    if (linkedError) {
      console.error("Error opening appointment:", linkedError);
      toast({
        title: "Couldn't open the booking",
        description: "Failed to open the booking",
        variant: "destructive",
      });
    }
  }, [linkedError, toast]);

  // `isFetching` still drives the refresh button's spinner — that is what it is
  // for. It must NOT drive the panel body: with keepPreviousData the rows are
  // on screen and correct-but-stale, and replacing them with a spinner on every
  // background refetch is the flash this change removes.
  const refreshing = isLoading || isFetching;
  const showLoadingPanel = isLoading && !data;
  const appointments = data?.appointments ?? [];
  const counts = data?.counts ?? {
    all: 0,
    issues: 0,
    scheduled: 0,
    completed: 0,
  };
  const totalPages = data?.pagination.totalPages ?? 1;
  // Counts come only from this filter's own successful read, never a zero or the last filter's.
  const countsShown = data !== undefined && !isPlaceholderData;
  const countOf = (n: number) => (countsShown ? n : "—");

  // Sonar S3358 — an if/else chain instead of a nested ternary for which
  // tab panel renders.
  let tabPanelKind: "awaiting-payment" | "loading" | "error" | "empty" | "list";
  if (activeTab === "awaiting-payment") tabPanelKind = "awaiting-payment";
  else if (showLoadingPanel) tabPanelKind = "loading";
  // The last filter's empty list says nothing about this one.
  else if (isPlaceholderData && appointments.length === 0)
    tabPanelKind = "loading";
  // "No appointments found" is only ever the answer of a read that succeeded.
  else if (isError && appointments.length === 0) tabPanelKind = "error";
  else if (appointments.length === 0) tabPanelKind = "empty";
  else tabPanelKind = "list";

  const openBooking = (appointmentId: string) => {
    // A second click on a booking whose read failed asks again.
    if (appointmentId === pendingOpenId && linked.isError) {
      void linked.refetch();
    }
    setPendingOpenId(appointmentId);
  };
  const toOpen = pendingOpenId
    ? (appointments.find((a) => a.id === pendingOpenId) ??
      linked.data?.appointments.find((a) => a.id === pendingOpenId))
    : undefined;
  if (toOpen) {
    setPendingOpenId(null);
    setSelectedAppointment(toOpen);
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Appointments"
        description="Every booking on the platform, with its money and ops actions."
        actions={
          <Button
            variant="outline"
            onClick={() => refetch()}
            disabled={refreshing}
          >
            <RefreshCw
              className={`h-4 w-4 mr-2 ${refreshing ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
        }
      />

      {beforeContent?.(openBooking)}

      {linkedError && (
        <ErrorState
          title="Couldn't open that booking"
          description="The list below is unchanged. Try again to open it."
          onRetry={() => void linked.refetch()}
          error={linkedError}
        />
      )}

      {/* Global counts within the filters (#897), not the current page. */}
      <StatRow>
        <Stat
          label="Appointments"
          value={countOf(counts.all)}
          icon={Calendar}
        />
        <Stat
          label="Issues"
          value={countOf(counts.issues)}
          icon={AlertTriangle}
          tone={countsShown && counts.issues > 0 ? "warning" : "neutral"}
        />
        <Stat
          label="Scheduled"
          value={countOf(counts.scheduled)}
          icon={Clock}
        />
        <Stat
          label="Completed"
          value={countOf(counts.completed)}
          icon={CheckCircle2}
        />
      </StatRow>

      {/* Tabs and Filters */}
      <div className="space-y-4">
        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <div className="flex flex-col sm:flex-row gap-4 justify-between">
            <TabsList>
              <TabsTrigger value="all">All</TabsTrigger>
              <TabsTrigger value="issue" className="gap-1">
                Issues
                {countsShown && counts.issues > 0 && (
                  <Badge variant="destructive" className="ml-1 h-5 px-1.5">
                    {counts.issues}
                  </Badge>
                )}
              </TabsTrigger>
              <TabsTrigger value="awaiting-payment">
                Awaiting payment
              </TabsTrigger>
              <TabsTrigger value="scheduled">Scheduled</TabsTrigger>
              <TabsTrigger value="completed">Completed</TabsTrigger>
            </TabsList>

            <FilterBar
              search={{
                label: "Search appointments",
                placeholder: "Search...",
                value: search,
                onChange: list.setQ,
              }}
              selects={[
                {
                  key: "type",
                  label: "Type",
                  value: typeFilter,
                  options: TYPE_OPTIONS,
                  onChange: setTypeFilter,
                },
              ]}
              onClear={() => setParams({ q: "", filters: { type: null } })}
              canClear={Boolean(search) || typeFilter !== DEFAULT_TYPE}
              className="min-w-0 flex-1"
            />
          </div>

          {/* All Tabs Content */}
          <TabsContent value={activeTab} className="mt-4">
            {tabPanelKind === "awaiting-payment" && (
              <AwaitingPaymentPanel onOpenBooking={openBooking} />
            )}
            {tabPanelKind === "loading" && (
              <div className="flex items-center justify-center h-64">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
              </div>
            )}
            {tabPanelKind === "error" && (
              <Card>
                <CardContent>
                  <ErrorState
                    title="Couldn't load appointments"
                    description="The list did not load, so it is not shown. Try again."
                    onRetry={() => void refetch()}
                    error={error}
                  />
                </CardContent>
              </Card>
            )}
            {tabPanelKind === "empty" && (
              <Card>
                <CardContent className="flex flex-col items-center justify-center h-64 text-muted-foreground">
                  <Calendar className="h-12 w-12 mb-4 text-muted-foreground/40" />
                  <p>No appointments found</p>
                </CardContent>
              </Card>
            )}
            {tabPanelKind === "list" && (
              <div className="space-y-3">
                {appointments.map((appointment) => {
                  const TypeIcon = getTypeIcon(appointment.type);
                  return (
                    <Card
                      key={appointment.id}
                      className="cursor-pointer transition-shadow hover:shadow-md"
                      onClick={() => setSelectedAppointment(appointment)}
                    >
                      <CardContent className="p-4">
                        <div className="flex items-start justify-between">
                          <div className="flex items-start gap-3">
                            <div className="rounded-lg bg-muted p-2">
                              <TypeIcon className="h-4 w-4" />
                            </div>
                            <div>
                              <div className="flex items-center gap-2 flex-wrap">
                                <p className="font-medium">
                                  {appointment.title}
                                </p>
                                <Badge variant="outline">
                                  {humanizeEnum(appointment.type)}
                                </Badge>
                                <StatusBadge {...staffStatus(appointment)} />
                                {appointment.hasIssue && (
                                  <StatusBadge
                                    label={appointment.issueType ?? "Issue"}
                                    tone="warning"
                                  />
                                )}
                              </div>
                              <div className="flex items-center gap-4 mt-2">
                                {appointment.consultant && (
                                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                                    <Avatar className="h-5 w-5">
                                      <AvatarImage
                                        src={
                                          appointment.consultant.avatar || ""
                                        }
                                      />
                                      <AvatarFallback className="text-xs">
                                        {(
                                          appointment.consultant.name ||
                                          appointment.consultant.email ||
                                          "C"
                                        )
                                          .charAt(0)
                                          .toUpperCase()}
                                      </AvatarFallback>
                                    </Avatar>
                                    <span>
                                      {appointment.consultant.name || "Unknown"}
                                    </span>
                                  </div>
                                )}
                                {appointment.consultee && (
                                  <>
                                    <span className="text-muted-foreground/70">
                                      →
                                    </span>
                                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                                      <Avatar className="h-5 w-5">
                                        <AvatarImage
                                          src={
                                            appointment.consultee.avatar || ""
                                          }
                                        />
                                        <AvatarFallback className="text-xs">
                                          {(
                                            appointment.consultee.name ||
                                            appointment.consultee.email ||
                                            "U"
                                          )
                                            .charAt(0)
                                            .toUpperCase()}
                                        </AvatarFallback>
                                      </Avatar>
                                      <span>
                                        {appointment.consultee.name ||
                                          "Unknown"}
                                      </span>
                                    </div>
                                  </>
                                )}
                              </div>
                              <div className="flex items-center gap-4 mt-2 text-xs text-muted-foreground/70">
                                <span className="flex items-center gap-1">
                                  <Calendar className="h-3 w-3" />
                                  <OperatorTime
                                    value={appointment.scheduledAt}
                                  />
                                </span>
                                {appointment.duration > 0 && (
                                  <span className="flex items-center gap-1">
                                    <Clock className="h-3 w-3" />
                                    {appointment.duration} min
                                  </span>
                                )}
                                {appointment.free && <span>Free</span>}
                                {appointment.payment && !appointment.free && (
                                  <span>
                                    {formatCurrency(
                                      appointment.payment.amountPaise,
                                      SETTLEMENT_CURRENCY,
                                    )}{" "}
                                    •{" "}
                                    {
                                      paymentStatusBadge(
                                        appointment.payment.status,
                                      ).label
                                    }
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </TabsContent>
        </Tabs>

        {/* Pagination — #1527 review — hidden on Awaiting payment, which owns
            its own list; without this, placeholderData could carry a
            previous tab's totalPages onto a tab that renders no pager. */}
        {activeTab !== "awaiting-payment" && totalPages > 1 && (
          <div className="flex justify-center gap-2 mt-4">
            <Button
              variant="outline"
              disabled={page <= 1}
              onClick={() => list.setPage(page - 1)}
            >
              Previous
            </Button>
            <span className="flex items-center px-4 text-sm text-muted-foreground">
              Page {page} of {totalPages}
            </span>
            <Button
              variant="outline"
              disabled={page >= totalPages}
              onClick={() => list.setPage(page + 1)}
            >
              Next
            </Button>
          </div>
        )}
      </div>

      {/* Appointment Detail Dialog */}
      <ResponsiveModal
        open={!!selectedAppointment}
        onOpenChange={() => setSelectedAppointment(null)}
      >
        <ResponsiveModalContent className="max-w-2xl">
          {selectedAppointment && (
            <>
              <ResponsiveModalHeader>
                <ResponsiveModalTitle className="flex items-center gap-2">
                  {(() => {
                    const TypeIcon = getTypeIcon(selectedAppointment.type);
                    return <TypeIcon className="h-5 w-5" />;
                  })()}
                  {selectedAppointment.title}
                </ResponsiveModalTitle>
                <ResponsiveModalDescription>
                  {selectedAppointment.id.slice(-8).toUpperCase()} •{" "}
                  {selectedAppointment.type}
                </ResponsiveModalDescription>
              </ResponsiveModalHeader>
              <div className="space-y-4">
                {/* Status */}
                <div className="flex items-center gap-2">
                  <StatusBadge {...staffStatus(selectedAppointment)} />
                  <Badge variant="outline">
                    {humanizeEnum(selectedAppointment.type)}
                  </Badge>
                  {selectedAppointment.hasIssue && (
                    <StatusBadge
                      label={selectedAppointment.issueType ?? "Issue"}
                      tone="warning"
                    />
                  )}
                </div>
                {staffStatusLine(selectedAppointment) && (
                  <p className="text-sm text-muted-foreground">
                    {staffStatusLine(selectedAppointment)}
                  </p>
                )}

                {/* Participants */}
                <div className="grid gap-4 sm:grid-cols-2">
                  {selectedAppointment.consultant && (
                    <div className="p-3 rounded-lg bg-muted">
                      <Label className="text-xs text-muted-foreground">
                        Expert
                      </Label>
                      <div className="flex items-center gap-2 mt-2">
                        <Avatar>
                          <AvatarImage
                            src={selectedAppointment.consultant.avatar || ""}
                          />
                          <AvatarFallback>
                            {(
                              selectedAppointment.consultant.name ||
                              selectedAppointment.consultant.email ||
                              "C"
                            )
                              .charAt(0)
                              .toUpperCase()}
                          </AvatarFallback>
                        </Avatar>
                        <div>
                          <p className="font-medium">
                            {selectedAppointment.consultant.name || "Unknown"}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {selectedAppointment.consultant.email}
                          </p>
                        </div>
                      </div>
                    </div>
                  )}
                  {selectedAppointment.consultee && (
                    <div className="p-3 rounded-lg bg-muted">
                      <Label className="text-xs text-muted-foreground">
                        Learner
                      </Label>
                      <div className="flex items-center gap-2 mt-2">
                        <Avatar>
                          <AvatarImage
                            src={selectedAppointment.consultee.avatar || ""}
                          />
                          <AvatarFallback>
                            {(
                              selectedAppointment.consultee.name ||
                              selectedAppointment.consultee.email ||
                              "U"
                            )
                              .charAt(0)
                              .toUpperCase()}
                          </AvatarFallback>
                        </Avatar>
                        <div>
                          <p className="font-medium">
                            {selectedAppointment.consultee.name || "Unknown"}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {selectedAppointment.consultee.email}
                          </p>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* Schedule */}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <Label className="text-xs text-muted-foreground">
                      Scheduled At
                    </Label>
                    <p>
                      <OperatorTime value={selectedAppointment.scheduledAt} />
                    </p>
                  </div>
                  {selectedAppointment.duration > 0 && (
                    <div>
                      <Label className="text-xs text-muted-foreground">
                        Duration
                      </Label>
                      <p>{selectedAppointment.duration} minutes</p>
                    </div>
                  )}
                </div>

                {/* Payment */}
                {selectedAppointment.payment && (
                  <div className="p-3 rounded-lg bg-muted">
                    <Label className="text-xs text-muted-foreground">
                      Payment Details
                    </Label>
                    <div className="grid gap-3 sm:grid-cols-3 mt-2">
                      <div>
                        <p className="text-lg font-bold">
                          {formatCurrency(
                            selectedAppointment.payment.amountPaise,
                            SETTLEMENT_CURRENCY,
                          )}
                        </p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">Status</p>
                        <p>
                          {
                            paymentStatusBadge(
                              selectedAppointment.payment.status,
                            ).label
                          }
                        </p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">Gateway</p>
                        <p>
                          {gatewayLabel(selectedAppointment.payment.gateway)}
                        </p>
                      </div>
                    </div>
                  </div>
                )}

                {/* Audit trail (#1319 PR 8 / #448) — mounted with the modal, so
                    the trail is fetched only for the row an operator opened. */}
                <AppointmentTimeline appointmentId={selectedAppointment.id} />

                {renderOps?.(selectedAppointment.id)}
              </div>
              <ResponsiveModalFooter>
                <Button
                  variant="outline"
                  onClick={() => setSelectedAppointment(null)}
                >
                  Close
                </Button>
              </ResponsiveModalFooter>
            </>
          )}
        </ResponsiveModalContent>
      </ResponsiveModal>
    </div>
  );
}
