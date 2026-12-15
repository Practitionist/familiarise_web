"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RotateCcw } from "lucide-react";

import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { pagedListFilters } from "@/components/dashboard/shared/paged-list-filters";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import { countLabel } from "@/lib/ui/count-label";
import { humanizeEnum } from "@/lib/ui/tone";

import {
  GrantFeeWaiverDialog,
  RevokeFeeWaiverDialog,
} from "./FeeWaiverDialogs";
import { ReferralPerson, ReferralsListCard } from "./ReferralsListCard";
import {
  REFERRAL_PAGE_SIZE,
  deriveWaiverState,
  fetchReferralList,
  fmtDate,
  type FeeWaiverItem,
} from "./referral-shared";

const ALL = "ALL";

const REASON_OPTIONS = [
  { value: ALL, label: "All kinds" },
  { value: "REFERRED_EXPERT", label: "Referred expert" },
  { value: "REFERRING_EXPERT", label: "Referring expert" },
  { value: "FOUNDING_EXPERT", label: "Founding expert" },
];

const STATUS_OPTIONS = [
  { value: ALL, label: "All statuses" },
  { value: "ACTIVE", label: "Active" },
  { value: "EXHAUSTED", label: "Used up" },
  { value: "EXPIRED", label: "Expired" },
];

function fetchFeeWaivers(params: {
  q: string;
  status: string;
  reason: string;
  page: number;
}) {
  const sp = new URLSearchParams();
  if (params.q.trim()) sp.set("q", params.q.trim());
  if (params.status && params.status !== ALL) sp.set("status", params.status);
  if (params.reason && params.reason !== ALL) sp.set("reason", params.reason);
  sp.set("page", String(params.page));
  sp.set("limit", String(REFERRAL_PAGE_SIZE));
  return fetchReferralList<FeeWaiverItem>(
    "/api/admin/referrals/waivers",
    sp,
    "Failed to load fee waivers",
  );
}

const FEE_WAIVER_COLUMNS: ResponsiveColumn<FeeWaiverItem>[] = [
  {
    key: "expert",
    header: "Expert",
    primary: true,
    cell: (w) => <ReferralPerson person={w.expertProfile.user} />,
  },
  {
    key: "reason",
    header: "Kind",
    cell: (w) => (
      <Badge variant="outline" className="text-[11px] font-normal">
        {humanizeEnum(w.reason)}
      </Badge>
    ),
  },
  {
    key: "sessionsRemaining",
    header: "Fee-free sessions",
    cell: (w) => (
      <span className="font-semibold tabular-nums">
        {w.sessionsRemaining} left, expires {fmtDate(w.expiresAt)}
      </span>
    ),
  },
  {
    key: "status",
    header: "Status",
    cell: (w) => <StatusBadge {...deriveWaiverState(w)} />,
  },
];

/** Row actions built outside render, so the table never remounts them. */
function waiverActions(onRevoke: (waiver: FeeWaiverItem) => void) {
  return function WaiverActions(w: FeeWaiverItem) {
    if (w.sessionsRemaining <= 0) return null;
    return (
      <Button size="sm" variant="outline" onClick={() => onRevoke(w)}>
        <RotateCcw className="mr-1 h-3.5 w-3.5" /> Revoke
      </Button>
    );
  };
}

/** Experts' fee-free sessions; an admin grants a waiver or revokes what is left of one. */
export function FeeWaiversTab() {
  const { can } = useBackofficeCapability();
  const canManage = can("referrals.manage");
  const [q, setQ] = useState("");
  const [statusFilter, setStatusFilter] = useState(ALL);
  const [reasonFilter, setReasonFilter] = useState(ALL);
  const [page, setPage] = useState(1);
  const [grantOpen, setGrantOpen] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<FeeWaiverItem | null>(null);
  const rowActions = useMemo(() => waiverActions(setRevokeTarget), []);

  const waiversQuery = useQuery({
    queryKey: [
      "admin-fee-waivers",
      { q, status: statusFilter, reason: reasonFilter, page },
    ],
    queryFn: () =>
      fetchFeeWaivers({
        q,
        status: statusFilter,
        reason: reasonFilter,
        page,
      }),
  });

  const total = waiversQuery.data?.total ?? 0;
  const waiverCountLabel = countLabel(
    { loading: waiversQuery.isLoading, failed: waiversQuery.isError },
    total,
    () => `${total} ${total === 1 ? "fee waiver" : "fee waivers"}`,
    "Fee waivers couldn't be loaded",
  );

  return (
    <>
      <ReferralsListCard<FeeWaiverItem>
        title={waiverCountLabel}
        description="Sessions on which an expert pays no platform fee."
        actionLabel={canManage ? "Grant fee waiver" : undefined}
        onAction={() => setGrantOpen(true)}
        filters={pagedListFilters({
          search: {
            label: "Search fee waivers",
            placeholder: "Expert name, email or referral ID",
            value: q,
            onChange: setQ,
          },
          selects: [
            {
              key: "reason",
              label: "Filter by waiver kind",
              value: reasonFilter,
              onChange: setReasonFilter,
              options: REASON_OPTIONS,
            },
            {
              key: "status",
              label: "Filter by waiver status",
              value: statusFilter,
              onChange: setStatusFilter,
              options: STATUS_OPTIONS,
            },
          ],
          setPage,
          allValue: ALL,
        })}
        isLoading={waiversQuery.isLoading}
        error={
          waiversQuery.isError && !waiversQuery.data ? waiversQuery.error : null
        }
        onRetry={() => void waiversQuery.refetch()}
        emptyTitle="No fee waivers yet"
        columns={FEE_WAIVER_COLUMNS}
        rows={waiversQuery.data?.data ?? []}
        rowActions={canManage ? rowActions : undefined}
        page={page}
        total={total}
        onPageChange={setPage}
      />

      {canManage && (
        <GrantFeeWaiverDialog open={grantOpen} onOpenChange={setGrantOpen} />
      )}

      {revokeTarget && canManage && (
        <RevokeFeeWaiverDialog
          waiver={revokeTarget}
          open
          onOpenChange={(v) => !v && setRevokeTarget(null)}
        />
      )}
    </>
  );
}
