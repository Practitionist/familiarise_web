"use client";

/** Payouts › Payouts: every payout, and preparing one from what is ready. */
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Facts, Note, Refreshing } from "@/components/dashboard/form/parts";
import { LinkRow } from "@/components/dashboard/LinkRow";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import { useListParams } from "@/hooks/useListParams";
import { useRerenderAfter } from "@/hooks/useRerenderAfter";
import { toast } from "@/hooks/use-toast";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { orgApi } from "@/lib/dashboard/org-commerce/request";
import { counted, shortDate } from "../billing/billing-words";
import { ZonedDay } from "../billing/ZonedDay";
import {
  fetchPayouts,
  fetchReadiness,
  payoutsKey,
  refreshPayouts,
  sendPayoutChange,
  type PayoutsPage,
  type Readiness,
} from "./payout-api";
import {
  notReady,
  PAYOUT_STATES,
  payoutState,
  periodWords,
} from "./payout-words";

const HELP = "/dashboard/go/auto/support";

/** Why nothing can be prepared while something is ready, and what ends it. */
function WhyNot({
  orgId,
  ready,
  canChangeAccount,
}: Readonly<{ orgId: string; ready: Readiness; canChangeAccount: boolean }>) {
  const why = notReady(ready);
  const toAccount = (label: string) => (
    <Button asChild variant="outline" className="min-h-10 bg-background">
      <Link href={`/dashboard/organization/${orgId}/payouts?tab=account`}>
        {label}
      </Link>
    </Button>
  );
  const help = (
    <Button asChild variant="outline" className="min-h-10 bg-background">
      <Link href={HELP}>Ask us</Link>
    </Button>
  );
  switch (why) {
    case "no-account":
      return (
        <Note action={canChangeAccount && toAccount("Add bank account")}>
          <strong className="font-semibold">
            {rupees(ready.amountPaise)} is ready, and needs somewhere to go.
          </strong>{" "}
          {canChangeAccount
            ? "Add a bank account and we can pay you."
            : "An owner adds the bank account."}
        </Note>
      );
    case "checking-account":
      return ready.account?.status === "PENDING_VERIFICATION" ? (
        <Note action={toAccount("See bank account")}>
          <strong className="font-semibold">
            We’re checking your bank account.
          </strong>{" "}
          You can prepare a payout once that’s done.
        </Note>
      ) : (
        <Note tone="error" action={toAccount("See bank account")}>
          <strong className="font-semibold">
            We can’t pay into your bank account.
          </strong>{" "}
          {canChangeAccount
            ? "Check the details, or add another one."
            : "An owner can check the details, or add another one."}
        </Note>
      );
    case "waiting":
      return (
        <Note>
          <strong className="font-semibold">
            Your bank details were just added or changed.
          </strong>{" "}
          For safety, payouts to them start on{" "}
          <ZonedDay at={ready.account?.waitsUntil ?? ""} withTime />.
        </Note>
      );
    case "stopped":
      return (
        <Note tone="error" action={help}>
          <strong className="font-semibold">Payouts are stopped.</strong>{" "}
          Someone here asked us to check the bank account first.
        </Note>
      );
    case "paused":
      return (
        <Note>
          <strong className="font-semibold">
            We’ve paused payouts for now.
          </strong>{" "}
          What you’ve earned is safe, and you can prepare a payout once they’re
          back.
        </Note>
      );
    case "refunds":
      return (
        <Note action={help}>
          <strong className="font-semibold">
            There’s nothing left to pay out just now.
          </strong>{" "}
          More was returned to learners than is ready. New earnings make up the
          difference.
        </Note>
      );
    default:
      return null;
  }
}

function Prepare({
  orgId,
  ready,
}: Readonly<{ orgId: string; ready: Readiness }>) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        className="min-h-10"
        onClick={() => setOpen(true)}
      >
        Prepare a payout
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Prepare a payout?"
        description={`It gathers ${rupees(ready.amountPaise)} from ${counted(ready.bookings, "finished booking")}. We take off tax (TDS) and show you the exact amount. Nothing is sent until someone approves it.`}
        confirmLabel="Prepare it"
        onConfirm={async () => {
          await sendPayoutChange(orgId, "payouts", "POST", {
            periodStart: ready.from,
            periodEnd: new Date().toISOString(),
          });
          toast({ title: "It’s ready for approval" });
          await refreshPayouts(queryClient, orgId);
        }}
      />
    </>
  );
}

function Row({
  orgId,
  payout,
  live,
}: Readonly<{
  orgId: string;
  payout: PayoutsPage["data"][number];
  live: boolean;
}>) {
  const state = payoutState(payout, live);
  const paidOn =
    payout.status === "COMPLETED" && payout.processedAt
      ? `Paid ${shortDate(payout.processedAt)}`
      : state.label;
  return (
    <LinkRow
      href={`/dashboard/organization/${orgId}/payouts/${payout.id}`}
      title={periodWords(payout)}
      detail={
        // A payout that didn't go out has let its bookings go.
        payout._count.earnings > 0
          ? `${counted(payout._count.earnings, "booking")} · prepared ${shortDate(payout.createdAt)}`
          : `Prepared ${shortDate(payout.createdAt)}`
      }
    >
      <span className="flex items-center justify-between gap-3 sm:justify-end">
        <span className="text-sm font-semibold tabular-nums">
          {rupees(payout.amountPaise)}
        </span>
        <StatusBadge {...state} label={paidOn} size="sm" />
      </span>
    </LinkRow>
  );
}

export function PayoutRunsPanel({
  orgId,
  canManage,
  canChangeAccount,
  livePayoutsEnabled,
}: Readonly<{
  orgId: string;
  canManage: boolean;
  canChangeAccount: boolean;
  livePayoutsEnabled: boolean;
}>) {
  const list = useListParams({ filterKeys: ["state"] });
  const { state } = list.filters;
  const filters = { page: list.page, state };
  const payouts = useQuery({
    queryKey: [...payoutsKey(orgId), "list", filters],
    queryFn: () => fetchPayouts(orgId, filters),
    placeholderData: keepPreviousData,
  });
  const readiness = useQuery({
    queryKey: [...payoutsKey(orgId), "ready"],
    queryFn: () => fetchReadiness(orgId),
  });
  useRerenderAfter(readiness.data?.account?.waitsUntil ?? null);

  if (payouts.isError && !payouts.data) {
    return (
      <ErrorState
        title="We couldn’t load your payouts"
        description="Your money is safe, and this isn’t a zero balance. Check your connection and try again."
        onRetry={() => void payouts.refetch()}
      />
    );
  }
  if (!payouts.data) return <PanelRowsSkeleton rows={4} />;

  const { data: rows, pagination, stats } = payouts.data;
  const ready = readiness.data;
  const every = stats.counts.total ?? 0;
  const waiting = stats.counts.PENDING ?? 0;
  const approved =
    (stats.counts.APPROVED ?? 0) + (stats.counts.PROCESSING ?? 0);
  const preparable = ready !== undefined && notReady(ready) === null;

  if (every === 0 && ready?.bookings === 0) {
    return (
      <>
        <Panel>
          <EmptyState
            className="px-5"
            title="No earnings to pay out yet"
            description="Your share of each paid booking shows under Earnings, then goes to your bank in a payout."
            action={
              canChangeAccount &&
              !ready.account && (
                <Button asChild className="min-h-10">
                  <Link
                    href={`/dashboard/organization/${orgId}/payouts?tab=account`}
                  >
                    Add your bank account
                  </Link>
                </Button>
              )
            }
          />
        </Panel>
      </>
    );
  }

  const movingHint = [
    waiting > 0 && `${waiting} to approve`,
    approved > 0 && `${approved} approved`,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <>
      {ready && canManage && (
        <WhyNot
          orgId={orgId}
          ready={ready}
          canChangeAccount={canChangeAccount}
        />
      )}
      {!livePayoutsEnabled && approved > 0 && (
        <Note>
          <strong className="font-semibold">
            We aren’t sending bank transfers at the moment.
          </strong>{" "}
          Approved payouts are kept for you, and go out as soon as we are.
        </Note>
      )}
      <Facts
        items={[
          {
            label: "Being paid out",
            value: rupees(stats.pendingPaise),
            hint: movingHint || "No payouts",
          },
          {
            label: "Ready to pay out",
            value: ready ? rupees(Math.max(0, ready.amountPaise)) : "–",
            hint: readiness.isError
              ? "We couldn’t load this"
              : counted(ready?.bookings ?? 0, "booking"),
          },
          {
            label: "Paid out so far",
            value: rupees(stats.totalPaidPaise),
            hint:
              stats.totalTdsPaise > 0
                ? `${rupees(stats.totalTdsPaise)} tax deducted (TDS)`
                : counted(stats.counts.COMPLETED ?? 0, "payout"),
          },
        ]}
      />
      <Panel
        title="Payouts"
        count={pagination.total}
        action={
          canManage && preparable && <Prepare orgId={orgId} ready={ready} />
        }
      >
        {every > 0 && (
          <FilterBar
            className="border-b border-border px-4 py-3 sm:px-5"
            selects={[
              {
                key: "state",
                label: "Status",
                value: state ?? "any",
                onChange: (v) =>
                  list.setFilter("state", v === "any" ? null : v),
                options: PAYOUT_STATES,
              },
            ]}
          />
        )}
        <Refreshing when={payouts.isPlaceholderData}>
          {rows.length === 0 && state !== null && (
            <NoResults onClear={list.clear} />
          )}
          {rows.length === 0 && state === null && (
            <EmptyState
              className="px-5"
              title="No payouts yet"
              description="We prepare one each week from what’s ready. You can also prepare one yourself."
            />
          )}
          {rows.length > 0 && (
            <PanelRows>
              {rows.map((p) => (
                <Row
                  key={p.id}
                  orgId={orgId}
                  payout={p}
                  live={livePayoutsEnabled}
                />
              ))}
            </PanelRows>
          )}
        </Refreshing>
        {pagination.total > pagination.limit && (
          <TablePagination
            className="border-t border-border px-4 py-3 sm:px-5"
            page={list.page}
            pageSize={pagination.limit}
            total={pagination.total}
            onPageChange={list.setPage}
          />
        )}
      </Panel>
      <p className="text-sm text-muted-foreground">
        Money reaches your bank only after an owner or finance approves the
        payout.{" "}
        {every > 0 && (
          <a
            href={orgApi(orgId, "payouts/export")}
            className="font-medium text-foreground underline underline-offset-4"
          >
            Download CSV
          </a>
        )}
      </p>
    </>
  );
}
