"use client";

import { usePathname } from "next/navigation";
import { useMemo, useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { DoorDialog } from "@/components/dashboard/backoffice/money/DoorDialog";
import { PlatformCancelDoor } from "@/components/dashboard/backoffice/money/PlatformCancelDoor";
import {
  MONEY_PAGE_SIZE,
  useMoneyList,
  type MoneyListParams,
} from "@/components/dashboard/backoffice/money/useMoneyList";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Stat, StatRow } from "@/components/dashboard/Stat";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { ResponsiveTable } from "@/components/ui/responsive-table";
import {
  mentorshipListPageSchema,
  type MentorshipListItem,
} from "@/lib/backoffice/money-list-schemas";

import { MentorshipRowActions, mentorshipColumns } from "./mentorship-columns";

const MENTORSHIPS_ENDPOINT = "/api/admin/subscriptions";
const MENTORSHIPS_QUERY_KEY = "operator-mentorships";
const CANCEL_INVALIDATE = [[MENTORSHIPS_QUERY_KEY], ["booking-ops"]];
const ALL = "all";
const FILTER_KEYS = ["status"] as const;
const STATUSES = ["active", "expiring_soon", "expired", "cancelled"] as const;

const statusParam = z.enum(STATUSES).nullable().catch(null);

const STATUS_OPTIONS = [
  { value: ALL, label: "All statuses" },
  { value: "active", label: "Active" },
  { value: "expiring_soon", label: "Expiring soon" },
  { value: "expired", label: "Expired" },
  { value: "cancelled", label: "Cancelled" },
];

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
              title: "Cancel this mentorship",
              description:
                "It has no booking yet, so it is only marked cancelled and nothing is refunded.",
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

/** The table's renderer for a mentorship's actions. */
function mentorshipRowActions(input: {
  basePath: string;
  canCancel: boolean;
  onCancel: (mentorship: MentorshipListItem) => void;
}) {
  return (mentorship: MentorshipListItem) => (
    <MentorshipRowActions
      mentorship={mentorship}
      basePath={input.basePath}
      canCancel={input.canCancel}
      onCancel={input.onCancel}
    />
  );
}

/** Every mentorship bought, newest first, with the payment that bought it. */
export function MentorshipsTab() {
  const { basePath, can } = useBackofficeCapability();
  const pathname = usePathname();
  const canOpenUsers = can("users.read");
  const canCancel = can("subscriptions.manage");
  const [cancelling, setCancelling] = useState<MentorshipListItem | null>(null);
  const mentorships = useMoneyList({
    endpoint: MENTORSHIPS_ENDPOINT,
    queryKey: MENTORSHIPS_QUERY_KEY,
    filterKeys: FILTER_KEYS,
    schema: mentorshipListPageSchema,
    failure: "Failed to fetch mentorships",
    toRequest: mentorshipRequest,
    toPaging: offsetPaging,
    rowsOf: (page) => page.subscriptions,
    totalOf: (page) => page.pagination.total,
    rowHref: (mentorship) => `${basePath}/payments/${mentorship.paymentId}`,
  });
  const { list } = mentorships;
  const columns = useMemo(
    () => mentorshipColumns({ basePath, canOpenUsers }),
    [basePath, canOpenUsers],
  );
  const filtered = mentorships.filterParams.size > 0;
  const stats = mentorships.page?.stats;
  const statusHref = (status: string) =>
    `${pathname}?tab=mentorships&status=${status}`;

  return (
    <div className="space-y-4">
      {stats && (
        <StatRow columns={3}>
          <Stat
            label="Active"
            value={stats.activeCount}
            href={statusHref("active")}
          />
          <Stat
            label="Expiring soon"
            value={stats.expiringCount}
            hint="Plan ends within 7 days"
            href={statusHref("expiring_soon")}
          />
          <Stat
            label="Expired"
            value={stats.expiredCount}
            href={statusHref("expired")}
          />
        </StatRow>
      )}
      <ResponsiveTable<MentorshipListItem>
        toolbar={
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
                options: STATUS_OPTIONS,
                onChange: (value) =>
                  list.setFilter("status", value === ALL ? null : value),
              },
            ]}
            canClear={filtered}
            onClear={mentorships.clear}
          />
        }
        columns={columns}
        rows={mentorships.rows}
        getRowId={(mentorship) => mentorship.id}
        currentRowId={mentorships.currentRowId}
        rowActions={mentorshipRowActions({
          basePath,
          canCancel,
          onCancel: setCancelling,
        })}
        isLoading={mentorships.isLoading}
        error={mentorships.isError}
        onRetry={() => void mentorships.refetch()}
        empty={
          filtered ? (
            <NoResults onClear={mentorships.clear} />
          ) : (
            <EmptyState title="No mentorships yet" />
          )
        }
      />
      {mentorships.total > 0 && (
        <TablePagination
          page={list.page}
          pageSize={MONEY_PAGE_SIZE}
          total={mentorships.total}
          onPageChange={list.setPage}
        />
      )}
      <CancelMentorship
        // A new dialog per mentorship, so a reason typed for one never carries to the next.
        key={cancelling?.id ?? "none"}
        mentorship={cancelling}
        onClose={() => setCancelling(null)}
      />
    </div>
  );
}
