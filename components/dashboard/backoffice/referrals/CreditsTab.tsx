"use client";

import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Figures,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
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

import { CreditDetailDialog, ReverseCreditDialog } from "./CreditDialogs";
import { GiveCreditDialog } from "./GiveCreditDialog";
import {
  CREDIT_SOURCE_LABEL,
  CREDIT_SOURCES,
  CREDITS_QUERY_KEY,
  REFERRAL_PAGE_SIZE,
  deriveCreditState,
  fetchReferralList,
  type ReferralCreditItem,
} from "./referral-shared";

const ALL = "ALL";

const SOURCE_OPTIONS = [
  { value: ALL, label: "Any reason" },
  ...CREDIT_SOURCES.map((s) => ({ value: s, label: CREDIT_SOURCE_LABEL[s] })),
];

const STATUS_OPTIONS = [
  { value: ALL, label: "All credit" },
  { value: "ACTIVE", label: "Ready to spend" },
  { value: "PENDING", label: "Not ready yet" },
  { value: "EXHAUSTED", label: "Used up" },
  { value: "EXPIRED", label: "Expired" },
  { value: "REVERSED", label: "Taken back" },
];

function fetchReferralCredits(params: {
  q: string;
  source: string;
  status: string;
  page: number;
}) {
  const sp = new URLSearchParams();
  if (params.q.trim()) sp.set("q", params.q.trim());
  if (params.source !== ALL) sp.set("source", params.source);
  if (params.status !== ALL) sp.set("status", params.status);
  sp.set("page", String(params.page));
  sp.set("limit", String(REFERRAL_PAGE_SIZE));
  return fetchReferralList<ReferralCreditItem>(
    "/api/admin/referrals/credits",
    sp,
    "Credit could not be loaded",
  );
}

/** Why they hold it, since when and until when, and how much is spent. */
function CreditFacts({ credit }: Readonly<{ credit: ReferralCreditItem }>) {
  const code = credit.user.referralCode;
  return (
    <>
      <span className="block">
        {CREDIT_SOURCE_LABEL[credit.source]} · given{" "}
        <OperatorTime value={credit.createdAt} kind="date" /> ·{" "}
        {credit.expiresAt ? (
          <>
            until <OperatorTime value={credit.expiresAt} kind="date" />
          </>
        ) : (
          "no end date"
        )}
      </span>
      <span className="block">
        {rupees(credit.usedAmountPaise)} of {rupees(credit.amountPaise)} spent
        {code && ` · code ${code.customCode || code.code}`}
      </span>
    </>
  );
}

/** Credit by person, reason and state; an admin gives some or takes back what is unspent. */
export function CreditsTab() {
  const { can } = useBackofficeCapability();
  const canManage = can("referrals.manage");
  const [q, setQ] = useState("");
  const [source, setSource] = useState(ALL);
  const [status, setStatus] = useState(ALL);
  const [page, setPage] = useState(1);
  const [giving, setGiving] = useState(false);
  const [looking, setLooking] = useState<ReferralCreditItem | null>(null);
  const [reversing, setReversing] = useState<ReferralCreditItem | null>(null);

  const query = useQuery({
    queryKey: [...CREDITS_QUERY_KEY, { q, source, status, page }],
    queryFn: () => fetchReferralCredits({ q, source, status, page }),
    placeholderData: keepPreviousData,
  });
  const filters = pagedListFilters({
    search: {
      label: "Search credit",
      placeholder: "Name, email or referral code",
      value: q,
      onChange: setQ,
    },
    selects: [
      {
        key: "source",
        label: "Why they have it",
        value: source,
        onChange: setSource,
        options: SOURCE_OPTIONS,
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
  const credits = query.data?.data ?? [];

  return (
    <>
      <ListPanel
        title="Credit"
        action={
          canManage && (
            <Button
              variant="outline"
              className="min-h-10"
              onClick={() => setGiving(true)}
            >
              Give credit
            </Button>
          )
        }
        filters={<FilterBar {...filters} />}
        loading={query.isLoading}
        failed={query.isError && !query.data}
        onRetry={() => void query.refetch()}
        errorTitle="Credit could not be loaded"
        isEmpty={credits.length === 0}
        empty={
          filters.canClear ? (
            <NoResults onClear={filters.onClear} />
          ) : (
            <EmptyState
              title="Nobody has credit yet"
              description="It shows here when a referral pays out, or when we give some."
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
        {credits.map((credit) => (
          <ListRow
            roomy
            key={credit.id}
            title={formatPerson(credit.user).primary}
            detail={<CreditFacts credit={credit} />}
            meta={
              <Figures amount={rupees(credit.remainingAmountPaise)} hint="left">
                <StatusBadge {...deriveCreditState(credit)} />
              </Figures>
            }
            actions={
              <>
                <Button variant="ghost" onClick={() => setLooking(credit)}>
                  See all
                </Button>
                {canManage &&
                  credit.remainingAmountPaise > 0 &&
                  credit.reversedAt === null && (
                    <Button
                      variant="outline"
                      onClick={() => setReversing(credit)}
                    >
                      Take back
                    </Button>
                  )}
              </>
            }
          />
        ))}
      </ListPanel>
      {giving && <GiveCreditDialog onClose={() => setGiving(false)} />}
      {looking && (
        <CreditDetailDialog credit={looking} onClose={() => setLooking(null)} />
      )}
      {reversing && (
        <ReverseCreditDialog
          credit={reversing}
          onClose={() => setReversing(null)}
        />
      )}
    </>
  );
}
