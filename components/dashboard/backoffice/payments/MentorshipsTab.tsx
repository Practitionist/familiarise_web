"use client";

import Link from "next/link";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { DoorDialog } from "@/components/dashboard/backoffice/money/DoorDialog";
import { PlatformCancelDoor } from "@/components/dashboard/backoffice/money/PlatformCancelDoor";
import {
  MONEY_PAGE_SIZE,
  useMoneyList,
  type MoneyListParams,
} from "@/components/dashboard/backoffice/money/useMoneyList";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { bookingHref } from "@/lib/backoffice/booking-href";
import {
  mentorshipListPageSchema,
  type MentorshipListItem,
} from "@/lib/backoffice/money-list-schemas";
import { mentorshipDisplayStatus } from "@/lib/labels/backoffice-labels";
import { OperatorTime } from "@/lib/time/operator-time";

const MENTORSHIPS_ENDPOINT = "/api/admin/mentorships";
const MENTORSHIPS_QUERY_KEY = "operator-mentorships";
const CANCEL_INVALIDATE = [[MENTORSHIPS_QUERY_KEY], ["booking-ops"]];
const ALL = "all";
const FILTER_KEYS = ["status"] as const;
const STATUSES = ["active", "expiring_soon", "expired", "cancelled"] as const;

const statusParam = z.enum(STATUSES).nullable().catch(null);

const STATUS_OPTIONS = [
  { value: ALL, label: "All mentorships" },
  { value: "active", label: "Running" },
  { value: "expiring_soon", label: "Ends soon" },
  { value: "expired", label: "Ended" },
  { value: "cancelled", label: "Cancelled" },
];

type MentorshipStats = z.infer<typeof mentorshipListPageSchema>["stats"];
/** The counts the route gives, by the filter that lists what each counts. */
const COUNT_OF: Record<string, (stats: MentorshipStats) => number> = {
  active: (stats) => stats.activeCount,
  expiring_soon: (stats) => stats.expiringCount,
  expired: (stats) => stats.expiredCount,
};

function mentorshipRequest(list: MoneyListParams): URLSearchParams {
  const status = statusParam.parse(list.filters.status ?? null);
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (list.q) params.set("search", list.q);
  return params;
}

/** The endpoint pages by offset. */
const offsetPaging = (page: number): Record<string, string> => ({
  limit: String(MONEY_PAGE_SIZE),
  offset: String((page - 1) * MONEY_PAGE_SIZE),
});

/**
 * A booked mentorship cancels through the booking's cancel, which refunds it;
 * one with no booking is only marked cancelled.
 */
function CancelMentorship({
  mentorship,
  onClose,
}: Readonly<{ mentorship: MentorshipListItem | null; onClose: () => void }>) {
  if (mentorship?.appointmentId) {
    return (
      <PlatformCancelDoor
        appointmentId={mentorship.appointmentId}
        open
        invalidate={CANCEL_INVALIDATE}
        onClose={onClose}
      />
    );
  }
  return (
    <DoorDialog
      door={
        mentorship?.mentorshipId
          ? {
              url: MENTORSHIPS_ENDPOINT,
              title: "Cancel this mentorship?",
              description:
                "It has no booking yet, so it is only marked cancelled. No money moves, and nothing is refunded.",
              confirm: "Cancel mentorship",
              body: { mentorshipId: mentorship.mentorshipId, action: "CANCEL" },
            }
          : null
      }
      invalidate={CANCEL_INVALIDATE}
      onClose={onClose}
    />
  );
}

/** Learner, expert, dates and the payment behind one mentorship. */
function planLine(m: MentorshipListItem) {
  return (
    <>
      {m.planTitle} · with {m.expertName ?? "an expert who has left"} ·{" "}
      {m.startDate ? (
        <>
          <OperatorTime value={m.startDate} kind="date" /> to{" "}
        </>
      ) : (
        "ends "
      )}
      <OperatorTime value={m.endDate} kind="date" fallback="no end yet" />
    </>
  );
}

/** Every mentorship bought, newest first; a row opens the payment that bought it. */
export function MentorshipsTab() {
  const { basePath, can } = useBackofficeCapability();
  const canCancel = can("mentorships.manage");
  const [cancelling, setCancelling] = useState<MentorshipListItem | null>(null);
  const paymentHref = (mentorship: MentorshipListItem) =>
    `${basePath}/payments/${mentorship.paymentId}`;
  const mentorships = useMoneyList({
    endpoint: MENTORSHIPS_ENDPOINT,
    queryKey: MENTORSHIPS_QUERY_KEY,
    filterKeys: FILTER_KEYS,
    schema: mentorshipListPageSchema,
    failure: "Failed to fetch mentorships",
    toRequest: mentorshipRequest,
    toPaging: offsetPaging,
    rowsOf: (page) => page.mentorships,
    totalOf: (page) => page.pagination.total,
    rowHref: paymentHref,
  });
  const { list } = mentorships;
  const filtered = mentorships.filterParams.size > 0;
  const stats = mentorships.page?.stats;
  const options = STATUS_OPTIONS.map((option) => {
    const count = stats && COUNT_OF[option.value]?.(stats);
    return count ? { ...option, label: `${option.label} (${count})` } : option;
  });

  return (
    <>
      <ListPanel
        filters={
          <FilterBar
            search={{
              label: "Search mentorships",
              placeholder: "Learner name or email",
              value: list.q,
              onChange: list.setQ,
            }}
            selects={[
              {
                key: "status",
                label: "Status",
                value: statusParam.parse(list.filters.status ?? null) ?? ALL,
                options,
                onChange: (value) =>
                  list.setFilter("status", value === ALL ? null : value),
              },
            ]}
            canClear={filtered}
            onClear={mentorships.clear}
          />
        }
        loading={mentorships.isLoading}
        failed={mentorships.isError}
        onRetry={() => void mentorships.refetch()}
        errorTitle="Mentorships could not be loaded"
        isEmpty={mentorships.rows.length === 0}
        empty={
          filtered ? (
            <NoResults onClear={mentorships.clear} />
          ) : (
            <EmptyState
              title="No mentorships yet"
              description="They show here once someone buys one."
            />
          )
        }
        pagination={{
          page: list.page,
          pageSize: MONEY_PAGE_SIZE,
          total: mentorships.total,
          onPageChange: list.setPage,
        }}
      >
        {mentorships.rows.map((m) => {
          const cancellable =
            canCancel && m.mentorshipId !== null && m.status !== "cancelled";
          return (
            <ListRow
              roomy
              key={m.id}
              href={paymentHref(m)}
              current={m.id === mentorships.currentRowId}
              title={m.userName}
              detail={planLine(m)}
              meta={<StatusBadge {...mentorshipDisplayStatus(m.status)} />}
              actions={
                (m.appointmentId ?? cancellable) && (
                  <>
                    {m.appointmentId && (
                      <Button variant="ghost" asChild>
                        <Link href={bookingHref(basePath, m.appointmentId)}>
                          Open the booking
                        </Link>
                      </Button>
                    )}
                    {cancellable && (
                      <Button
                        variant="outline"
                        onClick={() => setCancelling(m)}
                      >
                        Cancel it
                      </Button>
                    )}
                  </>
                )
              }
            />
          );
        })}
      </ListPanel>
      <CancelMentorship
        // A new dialog per mentorship, so a reason typed for one never carries to the next.
        key={cancelling?.id ?? "none"}
        mentorship={cancelling}
        onClose={() => setCancelling(null)}
      />
    </>
  );
}
