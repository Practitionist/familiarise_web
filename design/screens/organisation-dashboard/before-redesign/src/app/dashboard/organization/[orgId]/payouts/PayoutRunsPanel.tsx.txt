"use client";

import { useState } from "react";
import {
  keepPreviousData,
  useQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { Loader2, PauseCircle } from "lucide-react";

import { Stat, StatRow, StatSkeleton } from "@/components/dashboard/Stat";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FilterBar } from "@/components/dashboard/FilterBar";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatCurrencyAmount } from "@/utils/formatting";
import { humanizeEnum, type Tone } from "@/lib/ui/tone";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import { ORG_PAYOUT_PLATFORM_APPROVAL_RULE } from "@/lib/payments/payouts/payout-requirements";
import {
  approvedBatchCopy,
  ORG_PAYOUTS_PARKED_COPY,
  paidOutHint,
  payoutBatchConfirmCopy,
} from "@/lib/dashboard/hold-copy";

interface PayoutItem {
  id: string;
  amountPaise: number;
  netPayoutPaise: number;
  grossRevenuePaise: number;
  platformFeePaise: number;
  refundsPaise: number;
  tdsAmountPaise: number | null;
  clawbackRecoveredPaise: number;
  currency: string;
  status: string;
  periodStart: string;
  periodEnd: string;
  processedAt: string | null;
  createdAt: string;
  platformApprovalRequiredAt: string | null;
  platformHeldAt: string | null;
}

interface PayoutsResponse {
  data: PayoutItem[];
  pagination: {
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  };
  // #997 secondary findings — server-aggregated, org-wide (ignores the
  // status filter/page) so the summary cards don't shift as the table is
  // narrowed/paged.
  stats: {
    totalPaidPaise: number;
    totalTdsPaise: number;
    pendingPaise: number;
    counts: Record<string, number>;
  };
}

const PAGE_SIZE = 25;

async function fetchPayouts(
  orgId: string,
  offset: number,
  status: StatusFilter,
): Promise<PayoutsResponse> {
  const params = new URLSearchParams({
    limit: String(PAGE_SIZE),
    offset: String(offset),
  });
  if (status !== "ALL") params.set("status", status);
  const res = await fetch(`/api/organizations/${orgId}/payouts?${params}`);
  if (!res.ok) throw new Error("Failed to load payouts");
  return res.json();
}

// POST /payouts expects `{ periodStart, periodEnd }`. The dashboard
// "Create batch" button rolls up everything earned in the last 30 days
// since that matches the default cron cadence; admins running catch-up
// payouts can adjust via the API directly.
function defaultPayoutWindow(): { periodStart: Date; periodEnd: Date } {
  const periodEnd = new Date();
  const periodStart = new Date(periodEnd);
  periodStart.setDate(periodStart.getDate() - 30);
  return { periodStart, periodEnd };
}

// #1762-9 — what each state means on the ORG rail: a batch is created
// PENDING, an Owner or Billing admin approves it (#1851: the run pays
// APPROVED only), the weekly payout run claims it (PROCESSING) and the
// gateway settles it (COMPLETED / FAILED).
const STATUS: Record<string, { label: string; tone: Tone }> = {
  PENDING: { label: "Awaiting approval", tone: "caution" },
  APPROVED: { label: "Queued for the next run", tone: "info" },
  PROCESSING: { label: "Sending", tone: "info" },
  COMPLETED: { label: "Paid", tone: "success" },
  FAILED: { label: "Failed", tone: "critical" },
  CANCELLED: { label: "Cancelled", tone: "neutral" },
};

/** A large or recently re-routed payout also waits for Familiarise; a held one waits on Familiarise. */
function statusOf(payout: PayoutItem): { label: string; tone: Tone } {
  if (
    payout.platformHeldAt &&
    ["PENDING", "APPROVED"].includes(payout.status)
  ) {
    return { label: "Held by Familiarise", tone: "caution" };
  }
  if (payout.status === "PENDING" && payout.platformApprovalRequiredAt) {
    return { label: "Awaiting Familiarise approval", tone: "caution" };
  }
  return (
    STATUS[payout.status] ?? {
      label: humanizeEnum(payout.status),
      tone: "neutral" as const,
    }
  );
}

// Filter options for the status dropdown (#777 §B). "ALL" is "no filter".
const STATUS_FILTERS = [
  "ALL",
  "PENDING",
  "APPROVED",
  "PROCESSING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

const filterLabel = (s: StatusFilter, livePayoutsEnabled: boolean) => {
  if (s === "ALL") return "All statuses";
  return s === "APPROVED" && !livePayoutsEnabled
    ? "Held until transfers go live"
    : STATUS[s].label;
};

/** A refusal from the approve PATCH, with its typed code when it has one. */
class ApproveError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

async function approvePayout(
  orgId: string,
  payoutId: string,
  confirmSelfApproval?: string,
): Promise<void> {
  const res = await fetchWithReauth(
    `/api/organizations/${orgId}/payouts/${payoutId}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "APPROVED", confirmSelfApproval }),
    },
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new ApproveError(
      err.error || "Couldn't approve the payout batch.",
      err.code,
    );
  }
}

/** What approving a batch does, and who may approve it. */
const approveBatchCopy = (livePayoutsEnabled: boolean) =>
  `${approvedBatchCopy(livePayoutsEnabled)} A batch ${ORG_PAYOUT_PLATFORM_APPROVAL_RULE}, also waits for Familiarise to approve it. If you created this batch, another Owner or Billing admin approves it. If you are the only one here who can approve payouts, you approve your own batch by typing the organization's slug.`;

/**
 * Payouts › Runs: the org's settlement batches, created behind the typed org slug.
 * A batch is paid only once approved; its creator approves it only in a one-person org, by typing the slug.
 */
export function PayoutRunsPanel({
  orgId,
  orgSlug,
  canManage,
  canApprove,
  livePayoutsEnabled,
}: Readonly<{
  orgId: string;
  orgSlug: string;
  /** #1132 — payout batches are `payouts.manage` (OWNER + BILLING_ADMIN). */
  canManage: boolean;
  /** #1851 — `payouts.approve`. */
  canApprove: boolean;
  livePayoutsEnabled: boolean;
}>) {
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ALL");
  const [page, setPage] = useState(1);
  // The batch the server asked the sole approver to confirm by typing.
  const [selfApproveId, setSelfApproveId] = useState<string | null>(null);

  const refreshPayouts = () =>
    void queryClient.invalidateQueries({ queryKey: ["org-payouts", orgId] });

  const approve = async (payoutId: string) => {
    try {
      await approvePayout(orgId, payoutId);
      refreshPayouts();
    } catch (err) {
      // A refusal can mean the batch moved under us (approved or cancelled
      // elsewhere), so the list re-reads either way.
      refreshPayouts();
      if (
        err instanceof ApproveError &&
        err.code === "PAYOUT_SELF_APPROVAL_CONFIRM_REQUIRED"
      ) {
        setSelfApproveId(payoutId);
        return;
      }
      throw err;
    }
  };

  const { data, isPending, isError, refetch } = useQuery({
    queryKey: ["org-payouts", orgId, page, statusFilter],
    // Filter/page live in the key, so each value is its own query. Without
    // this, switching to one not yet fetched dropped `data` to undefined and
    // re-showed the loading branch. Same fix as #346 on the appointments list.
    placeholderData: keepPreviousData,
    queryFn: () => fetchPayouts(orgId, (page - 1) * PAGE_SIZE, statusFilter),
  });

  const createBatch = useMutation({
    mutationFn: async () => {
      const { periodStart, periodEnd } = defaultPayoutWindow();
      const res = await fetchWithReauth(`/api/organizations/${orgId}/payouts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          periodStart: periodStart.toISOString(),
          periodEnd: periodEnd.toISOString(),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        // Thrown message is shown inside the ConfirmDialog.
        throw new Error(err.error || "Couldn't create the payout batch.");
      }
      return res.json();
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["org-payouts", orgId] });
    },
  });

  const payouts = data?.data ?? [];
  const pagination = data?.pagination;
  const totalPages = pagination
    ? Math.max(1, Math.ceil(pagination.total / PAGE_SIZE))
    : 1;

  // Server-aggregated org-wide totals. "Paid out" counts only COMPLETED
  // payouts; "In flight" rolls up the rest.
  const stats = data?.stats;
  const totalPaid = stats?.totalPaidPaise ?? 0;
  const totalTds = stats?.totalTdsPaise ?? 0;
  const pendingAmount = stats?.pendingPaise ?? 0;
  const completedCount = stats?.counts.COMPLETED ?? 0;
  const totalPayoutsCount = stats?.counts.total ?? 0;
  const hasParkedPayouts =
    (stats?.counts.PROCESSING ?? 0) + (stats?.counts.APPROVED ?? 0) > 0;
  const awaitingApproval = stats?.counts.PENDING ?? 0;

  // The list itself is now server-paginated + server-filtered (`status`
  // query param), so `payouts` is already the page to render — no more
  // client-side re-filtering over an unbounded fetch (#777 §B superseded).
  const visiblePayouts = payouts;

  if (isPending) {
    return (
      <StatRow columns={3}>
        <StatSkeleton />
        <StatSkeleton />
        <StatSkeleton />
      </StatRow>
    );
  }
  if (isError) {
    // A fetch error must not read as an empty settlement ledger.
    return (
      <ErrorState
        title="Couldn't load payouts"
        description="This is a loading problem, not a zero balance."
        onRetry={() => void refetch()}
      />
    );
  }

  return (
    <>
      <StatRow columns={3}>
        <Stat
          label="Paid out (after TDS)"
          value={formatCurrencyAmount(totalPaid, "INR")}
          hint={paidOutHint(completedCount, totalTds)}
          tone="success"
        />
        <Stat
          label="In flight"
          value={formatCurrencyAmount(pendingAmount, "INR")}
          tone={pendingAmount > 0 ? "caution" : "neutral"}
        />
        <Stat label="Total payouts" value={totalPayoutsCount} />
      </StatRow>

      {/* #1851 — nothing is paid until approved, so a waiting batch must not
          sit unnoticed. */}
      {awaitingApproval > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          <p>
            Payout batches are paid only after an Owner or Billing admin
            approves them.
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setStatusFilter("PENDING");
              setPage(1);
            }}
          >
            Awaiting approval ({awaitingApproval})
          </Button>
        </div>
      )}

      {/* #776 §B: disbursement is gated until live payouts go-live;
                say so honestly rather than letting PROCESSING rows imply
                money is moving. */}
      {!livePayoutsEnabled && hasParkedPayouts && (
        <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          <PauseCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>{ORG_PAYOUTS_PARKED_COPY}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {/* Wave-4 (#1230) — CSV export for bank reconciliation. Plain
                  anchor: the endpoint streams a download and auth rides the
                  session cookie. */}
        <Button asChild size="sm" variant="outline">
          <a href={`/api/organizations/${orgId}/payouts/export`}>Export CSV</a>
        </Button>
        {canManage && (
          <ConfirmDialog
            {...payoutBatchConfirmCopy(livePayoutsEnabled)}
            requireTyped={orgSlug}
            onConfirm={async () => {
              await createBatch.mutateAsync();
            }}
            trigger={
              <Button size="sm" disabled={createBatch.isPending}>
                {createBatch.isPending && (
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                )}
                Create payout batch
              </Button>
            }
          />
        )}
      </div>

      {/* Payout history table */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0">
          <CardTitle className="text-base">Payout History</CardTitle>
          {totalPayoutsCount > 0 && (
            <FilterBar
              selects={[
                {
                  key: "status",
                  label: "Filter by status",
                  value: statusFilter,
                  options: STATUS_FILTERS.map((s) => ({
                    value: s,
                    label: filterLabel(s, livePayoutsEnabled),
                  })),
                  onChange: (v) => {
                    setStatusFilter(v as StatusFilter);
                    setPage(1);
                  },
                },
              ]}
            />
          )}
        </CardHeader>
        <CardContent>
          {totalPayoutsCount === 0 ? (
            <p className="text-sm text-zinc-500 text-center py-8">
              No payouts yet. Earnings accumulate, and a batch collects them to
              be paid out.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-zinc-500">
                    <th className="text-left py-2 font-medium">Period</th>
                    <th className="text-right py-2 font-medium">Gross</th>
                    <th className="text-right py-2 font-medium">Net</th>
                    <th className="text-center py-2 font-medium">Status</th>
                    <th className="text-right py-2 font-medium">Date</th>
                  </tr>
                </thead>
                <tbody>
                  {visiblePayouts.map((payout) => {
                    const cfg = statusOf(payout);
                    // While live payouts are off, an APPROVED or PROCESSING
                    // row is parked at the platform, not in flight.
                    const heldForEnablement =
                      !livePayoutsEnabled &&
                      (payout.status === "PROCESSING" ||
                        (payout.status === "APPROVED" &&
                          !payout.platformHeldAt));
                    // #1132 follow-up — the Net column shows the cash
                    // actually disbursed (amountPaise = net after TDS),
                    // not netPayoutPaise (pre-TDS org share). The
                    // tooltip itemizes every deduction the row carries;
                    // the rest is captioned, never faked.
                    const deduction =
                      payout.grossRevenuePaise - payout.amountPaise;
                    return (
                      <tr key={payout.id} className="border-b last:border-0">
                        <td className="py-3 text-zinc-700">
                          {new Date(payout.periodStart).toLocaleDateString()} -{" "}
                          {new Date(payout.periodEnd).toLocaleDateString()}
                        </td>
                        <td className="py-3 text-right text-zinc-500">
                          {formatCurrencyAmount(
                            payout.grossRevenuePaise,
                            payout.currency,
                          )}
                        </td>
                        <td className="py-3 text-right font-medium text-zinc-900">
                          {deduction > 0 ? (
                            <TooltipProvider delayDuration={200}>
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span className="cursor-help underline decoration-dotted underline-offset-2">
                                    {formatCurrencyAmount(
                                      payout.amountPaise,
                                      payout.currency,
                                    )}
                                  </span>
                                </TooltipTrigger>
                                <TooltipContent
                                  side="left"
                                  className="max-w-xs text-xs"
                                >
                                  <div className="space-y-0.5">
                                    <div className="flex justify-between gap-4">
                                      <span>Platform fee</span>
                                      <span>
                                        −
                                        {formatCurrencyAmount(
                                          payout.platformFeePaise,
                                          payout.currency,
                                        )}
                                      </span>
                                    </div>
                                    {payout.refundsPaise > 0 && (
                                      <div className="flex justify-between gap-4">
                                        <span>Refunds</span>
                                        <span>
                                          −
                                          {formatCurrencyAmount(
                                            payout.refundsPaise,
                                            payout.currency,
                                          )}
                                        </span>
                                      </div>
                                    )}
                                    {(payout.tdsAmountPaise ?? 0) > 0 && (
                                      <div className="flex justify-between gap-4">
                                        <span>TDS withheld</span>
                                        <span>
                                          −
                                          {formatCurrencyAmount(
                                            payout.tdsAmountPaise ?? 0,
                                            payout.currency,
                                          )}
                                        </span>
                                      </div>
                                    )}
                                    {payout.clawbackRecoveredPaise > 0 && (
                                      <div className="flex justify-between gap-4">
                                        <span>Clawback recovered</span>
                                        <span>
                                          −
                                          {formatCurrencyAmount(
                                            payout.clawbackRecoveredPaise,
                                            payout.currency,
                                          )}
                                        </span>
                                      </div>
                                    )}
                                    <div className="pt-1 text-[11px]">
                                      Disbursed cash — net of platform fee,
                                      refunds, TDS and any clawback recovered.
                                    </div>
                                  </div>
                                </TooltipContent>
                              </Tooltip>
                            </TooltipProvider>
                          ) : (
                            formatCurrencyAmount(
                              payout.amountPaise,
                              payout.currency,
                            )
                          )}
                        </td>
                        <td className="py-3 text-center">
                          {heldForEnablement ? (
                            <div className="flex flex-col items-center gap-0.5">
                              <StatusBadge label="Held" tone="caution" />
                              <span className="text-[11px] text-muted-foreground">
                                Transfers not live yet
                              </span>
                            </div>
                          ) : (
                            <div className="flex flex-col items-center gap-1">
                              <StatusBadge {...cfg} />
                              {canApprove &&
                                payout.status === "PENDING" &&
                                !payout.platformApprovalRequiredAt && (
                                  <ConfirmDialog
                                    title="Approve this payout batch?"
                                    description={approveBatchCopy(
                                      livePayoutsEnabled,
                                    )}
                                    confirmLabel="Approve"
                                    onConfirm={() => approve(payout.id)}
                                    trigger={
                                      <Button size="sm" variant="outline">
                                        Approve
                                      </Button>
                                    }
                                  />
                                )}
                            </div>
                          )}
                        </td>
                        <td className="py-3 text-right text-zinc-500">
                          {payout.processedAt
                            ? new Date(payout.processedAt).toLocaleDateString()
                            : new Date(payout.createdAt).toLocaleDateString()}
                        </td>
                      </tr>
                    );
                  })}
                  {visiblePayouts.length === 0 && (
                    <tr>
                      <td
                        colSpan={5}
                        className="py-8 text-center text-sm text-zinc-500"
                      >
                        No payouts match this filter.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={selfApproveId !== null}
        onOpenChange={(open) => !open && setSelfApproveId(null)}
        title="Approve your own payout batch?"
        description="You are the only person here who can approve payouts, so you can approve a batch you created. Type the organization's slug to confirm. The audit log records this as a self-approval."
        confirmLabel="Approve"
        requireTyped={orgSlug}
        onConfirm={async () => {
          if (!selfApproveId) return;
          await approvePayout(orgId, selfApproveId, orgSlug);
          setSelfApproveId(null);
          refreshPayouts();
        }}
      />

      {/* Pagination — the list is now server-paginated (#997 secondary
                findings), so paging is a real fetch, not a client slice. */}
      {totalPages > 1 && (
        <div className="flex justify-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={page <= 1}
            onClick={() => setPage((p) => p - 1)}
          >
            Previous
          </Button>
          <span className="flex items-center px-4 text-sm text-zinc-500">
            Page {page} of {totalPages}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </Button>
        </div>
      )}
    </>
  );
}
