"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Eye, RotateCcw } from "lucide-react";

import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { pagedListFilters } from "@/components/dashboard/shared/paged-list-filters";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import { countLabel } from "@/lib/ui/count-label";
import { humanizeEnum } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";

import { CreditDetailDialog, ReverseCreditDialog } from "./CreditDialogs";
import { IssueGoodwillCreditDialog } from "./IssueGoodwillCreditDialog";
import { ReferralPerson, ReferralsListCard } from "./ReferralsListCard";
import {
  CREDIT_SOURCES,
  REFERRAL_PAGE_SIZE,
  deriveCreditState,
  fetchReferralList,
  fmtDate,
  type ReferralCreditItem,
} from "./referral-shared";

const ALL = "ALL";

const SOURCE_OPTIONS = [
  { value: ALL, label: "All sources" },
  ...CREDIT_SOURCES.map((s) => ({ value: s, label: humanizeEnum(s) })),
];

const STATUS_OPTIONS = [
  { value: ALL, label: "All statuses" },
  { value: "PENDING", label: "Pending" },
  { value: "ACTIVE", label: "Available" },
  { value: "EXHAUSTED", label: "Used up" },
  { value: "EXPIRED", label: "Expired" },
  { value: "REVERSED", label: "Void" },
];

function fetchReferralCredits(params: {
  q: string;
  source: string;
  status: string;
  page: number;
}) {
  const sp = new URLSearchParams();
  if (params.q.trim()) sp.set("q", params.q.trim());
  if (params.source && params.source !== ALL) sp.set("source", params.source);
  if (params.status && params.status !== ALL) sp.set("status", params.status);
  sp.set("page", String(params.page));
  sp.set("limit", String(REFERRAL_PAGE_SIZE));
  return fetchReferralList<ReferralCreditItem>(
    "/api/admin/referrals/credits",
    sp,
    "Failed to load referral credits",
  );
}

const money = (paise: number, currency: string) =>
  formatCurrencyAmount(paise, currency);

const REFERRAL_CREDIT_COLUMNS: ResponsiveColumn<ReferralCreditItem>[] = [
  {
    key: "user",
    header: "User",
    primary: true,
    cell: (c) => <ReferralPerson person={c.user} />,
  },
  {
    key: "source",
    header: "Source",
    cell: (c) => (
      <div className="space-y-0.5">
        <Badge variant="outline" className="text-[11px] font-normal">
          {humanizeEnum(c.source)}
        </Badge>
        {c.user.referralCode && (
          <p className="font-mono text-[11px] text-muted-foreground">
            Code: {c.user.referralCode.customCode || c.user.referralCode.code}
          </p>
        )}
      </div>
    ),
  },
  {
    key: "amount",
    header: "Granted",
    className: "text-right",
    headClassName: "text-right",
    cell: (c) => (
      <span className="font-medium tabular-nums">
        {money(c.amountPaise, c.currency)}
      </span>
    ),
  },
  {
    key: "used",
    header: "Used",
    className: "text-right",
    headClassName: "text-right",
    cell: (c) => (
      <span className="tabular-nums text-muted-foreground">
        {money(c.usedAmountPaise, c.currency)}
      </span>
    ),
  },
  {
    key: "remaining",
    header: "Remaining",
    className: "text-right",
    headClassName: "text-right",
    cell: (c) => (
      <span className="font-semibold tabular-nums">
        {money(c.remainingAmountPaise, c.currency)}
      </span>
    ),
  },
  {
    key: "state",
    header: "State",
    cell: (c) => <StatusBadge {...deriveCreditState(c)} />,
  },
  {
    key: "expiresAt",
    header: "Expires",
    cell: (c) => (
      <span className="text-xs text-muted-foreground">
        {c.expiresAt ? fmtDate(c.expiresAt) : "No expiry"}
      </span>
    ),
  },
  {
    key: "createdAt",
    header: "Issued",
    cell: (c) => (
      <span className="text-xs text-muted-foreground">
        {fmtDate(c.createdAt)}
      </span>
    ),
  },
];

/** Row actions built outside render, so the table never remounts them. */
function creditActions(
  canManage: boolean,
  onInspect: (credit: ReferralCreditItem) => void,
  onReverse: (credit: ReferralCreditItem) => void,
) {
  return function CreditActions(c: ReferralCreditItem) {
    const canReverse =
      canManage && c.remainingAmountPaise > 0 && c.reversedAt === null;
    return (
      <div className="flex items-center justify-end gap-1">
        <Button size="sm" variant="ghost" onClick={() => onInspect(c)}>
          <Eye className="mr-1 h-3.5 w-3.5" /> Inspect
        </Button>
        {canReverse && (
          <Button size="sm" variant="outline" onClick={() => onReverse(c)}>
            <RotateCcw className="mr-1 h-3.5 w-3.5" /> Reverse
          </Button>
        )}
      </div>
    );
  };
}

/** Referral credits by person, source and state; an admin issues a goodwill credit or reverses an unused one. */
export function CreditsTab() {
  const { can } = useBackofficeCapability();
  const canManage = can("referrals.manage");
  const [q, setQ] = useState("");
  const [sourceFilter, setSourceFilter] = useState(ALL);
  const [statusFilter, setStatusFilter] = useState(ALL);
  const [page, setPage] = useState(1);
  const [issueOpen, setIssueOpen] = useState(false);
  const [detailTarget, setDetailTarget] = useState<ReferralCreditItem | null>(
    null,
  );
  const [reverseTarget, setReverseTarget] = useState<ReferralCreditItem | null>(
    null,
  );
  const rowActions = useMemo(
    () => creditActions(canManage, setDetailTarget, setReverseTarget),
    [canManage],
  );

  const creditsQuery = useQuery({
    queryKey: [
      "admin-referral-credits",
      { q, source: sourceFilter, status: statusFilter, page },
    ],
    queryFn: () =>
      fetchReferralCredits({
        q,
        source: sourceFilter,
        status: statusFilter,
        page,
      }),
  });

  const total = creditsQuery.data?.total ?? 0;
  const creditCountLabel = countLabel(
    { loading: creditsQuery.isLoading, failed: creditsQuery.isError },
    total,
    () => `${total} ${total === 1 ? "credit" : "credits"}`,
    "Credits couldn't be loaded",
  );

  return (
    <>
      <ReferralsListCard<ReferralCreditItem>
        title={creditCountLabel}
        description="Credit each person holds from a referral, a promotion or a goodwill grant."
        actionLabel={canManage ? "Issue goodwill credit" : undefined}
        onAction={() => setIssueOpen(true)}
        filters={pagedListFilters({
          search: {
            label: "Search by email, name, or referral code",
            placeholder: "Email, name, referral code or ID",
            value: q,
            onChange: setQ,
          },
          selects: [
            {
              key: "source",
              label: "Filter by source",
              value: sourceFilter,
              onChange: setSourceFilter,
              options: SOURCE_OPTIONS,
            },
            {
              key: "status",
              label: "Filter by status",
              value: statusFilter,
              onChange: setStatusFilter,
              options: STATUS_OPTIONS,
            },
          ],
          setPage,
          allValue: ALL,
        })}
        isLoading={creditsQuery.isLoading}
        error={
          creditsQuery.isError && !creditsQuery.data ? creditsQuery.error : null
        }
        onRetry={() => void creditsQuery.refetch()}
        emptyTitle="No referral credits yet"
        columns={REFERRAL_CREDIT_COLUMNS}
        rows={creditsQuery.data?.data ?? []}
        rowActions={rowActions}
        page={page}
        total={total}
        onPageChange={setPage}
      />

      {canManage && (
        <IssueGoodwillCreditDialog
          open={issueOpen}
          onOpenChange={setIssueOpen}
        />
      )}

      {detailTarget && (
        <CreditDetailDialog
          credit={detailTarget}
          open
          onOpenChange={(v) => !v && setDetailTarget(null)}
        />
      )}

      {reverseTarget && canManage && (
        <ReverseCreditDialog
          credit={reverseTarget}
          open
          onOpenChange={(v) => !v && setReverseTarget(null)}
        />
      )}
    </>
  );
}
