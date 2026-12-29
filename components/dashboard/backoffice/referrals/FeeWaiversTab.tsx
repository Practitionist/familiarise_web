"use client";

import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { Figures } from "@/components/dashboard/backoffice/money/money-parts";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { pagedListFilters } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { formatPerson } from "@/lib/backoffice/person";
import { OperatorTime } from "@/lib/time/operator-time";

import {
  GrantFeeWaiverDialog,
  RevokeFeeWaiverDialog,
} from "./FeeWaiverDialogs";
import { FoundingPlaces } from "./FoundingPlaces";
import {
  REFERRAL_PAGE_SIZE,
  WAIVER_KIND_LABEL,
  WAIVERS_QUERY_KEY,
  deriveWaiverState,
  fetchReferralList,
  type FeeWaiverItem,
} from "./referral-shared";

const ALL = "ALL";

const REASON_OPTIONS = [
  { value: ALL, label: "Any reason" },
  ...(["REFERRED_EXPERT", "REFERRING_EXPERT", "FOUNDING_EXPERT"] as const).map(
    (kind) => ({ value: kind, label: WAIVER_KIND_LABEL[kind] }),
  ),
];

const STATUS_OPTIONS = [
  { value: ALL, label: "All free sessions" },
  { value: "ACTIVE", label: "Running" },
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
  if (params.status !== ALL) sp.set("status", params.status);
  if (params.reason !== ALL) sp.set("reason", params.reason);
  sp.set("page", String(params.page));
  sp.set("limit", String(REFERRAL_PAGE_SIZE));
  return fetchReferralList<FeeWaiverItem>(
    "/api/admin/referrals/waivers",
    sp,
    "Free sessions could not be loaded",
  );
}

/** Experts' free sessions; an admin gives some or takes away what is left. */
export function FeeWaiversTab() {
  const { can } = useBackofficeCapability();
  const canManage = can("referrals.manage");
  const [q, setQ] = useState("");
  const [status, setStatus] = useState(ALL);
  const [reason, setReason] = useState(ALL);
  const [page, setPage] = useState(1);
  const [giving, setGiving] = useState(false);
  const [revoking, setRevoking] = useState<FeeWaiverItem | null>(null);

  const query = useQuery({
    queryKey: [...WAIVERS_QUERY_KEY, { q, status, reason, page }],
    queryFn: () => fetchFeeWaivers({ q, status, reason, page }),
    placeholderData: keepPreviousData,
  });
  const filters = pagedListFilters({
    search: {
      label: "Search free sessions",
      placeholder: "Expert name or email",
      value: q,
      onChange: setQ,
    },
    selects: [
      {
        key: "reason",
        label: "Why they have them",
        value: reason,
        onChange: setReason,
        options: REASON_OPTIONS,
      },
      {
        key: "status",
        label: "State",
        value: status,
        onChange: setStatus,
        options: STATUS_OPTIONS,
      },
    ],
    setPage,
    allValue: ALL,
  });
  const waivers = query.data?.data ?? [];

  return (
    <>
      <FoundingPlaces
        canManage={canManage}
        onSeeWho={() => {
          setQ("");
          setStatus(ALL);
          setReason("FOUNDING_EXPERT");
          setPage(1);
        }}
      />
      <ListPanel
        title="Free sessions for experts"
        action={
          canManage && (
            <Button
              variant="outline"
              className="min-h-10"
              onClick={() => setGiving(true)}
            >
              Give free sessions
            </Button>
          )
        }
        filters={<FilterBar {...filters} />}
        loading={query.isLoading}
        failed={query.isError && !query.data}
        onRetry={() => void query.refetch()}
        errorTitle="Free sessions could not be loaded"
        isEmpty={waivers.length === 0}
        empty={
          filters.canClear ? (
            <NoResults onClear={filters.onClear} />
          ) : (
            <EmptyState
              title="No expert has free sessions"
              description="They show here when an expert earns some, or when we give them."
            />
          )
        }
        stale={query.isPlaceholderData}
        pagination={{
          page,
          pageSize: REFERRAL_PAGE_SIZE,
          total: query.data?.total ?? 0,
          onPageChange: setPage,
        }}
      >
        {waivers.map((waiver) => (
          <ListRow
            roomy
            key={waiver.id}
            title={formatPerson(waiver.expertProfile.user).primary}
            detail={
              <>
                {WAIVER_KIND_LABEL[waiver.reason]} · given{" "}
                <OperatorTime value={waiver.createdAt} kind="date" /> · until{" "}
                <OperatorTime value={waiver.expiresAt} kind="date" />
              </>
            }
            meta={
              <Figures amount={`${waiver.sessionsRemaining} left`}>
                <StatusBadge {...deriveWaiverState(waiver)} />
              </Figures>
            }
            actions={
              canManage &&
              waiver.sessionsRemaining > 0 && (
                <Button variant="outline" onClick={() => setRevoking(waiver)}>
                  Take away
                </Button>
              )
            }
          />
        ))}
      </ListPanel>
      {giving && <GrantFeeWaiverDialog onClose={() => setGiving(false)} />}
      {revoking && (
        <RevokeFeeWaiverDialog
          waiver={revoking}
          onClose={() => setRevoking(null)}
        />
      )}
    </>
  );
}
