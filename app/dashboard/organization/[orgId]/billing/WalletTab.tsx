"use client";

/** Billing › Wallet: what is in it, adding money, the low-balance alert, and every movement. */
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { TableSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { TextField } from "@/components/dashboard/form/fields";
import { Note, Refreshing } from "@/components/dashboard/form/parts";
import {
  Panel,
  PanelLink,
  PanelRow,
  PanelRows,
} from "@/components/dashboard/Panel";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { refusalText } from "@/lib/dashboard/org-commerce/request";
import { walletReasonLabel } from "@/lib/labels/money-labels";
import { useOrgRole } from "../useOrgRole";
import { AddMoneyDialog, settledTopUpToast } from "./AddMoneyDialog";
import {
  fetchTopUpStatus,
  fetchWallet,
  saveLowBalanceAlert,
  walletKey,
} from "./wallet-api";
import { ZonedDay } from "./ZonedDay";

/** How often a payment still awaiting the bank is checked again. */
const PENDING_REFETCH_MS = 5000;

/** Watches the newest unconfirmed payment and says how it ended, once. */
function usePendingTopUp(orgId: string, topUpId: string | null) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const announced = useRef(new Set<string>());
  const settled = useQuery({
    queryKey: ["org-wallet-top-up", orgId, topUpId],
    queryFn: () => fetchTopUpStatus(orgId, topUpId ?? ""),
    enabled: topUpId !== null,
    refetchInterval: PENDING_REFETCH_MS,
  }).data;
  const { topUpId: id, status, amountPaise } = settled ?? {};
  useEffect(() => {
    if (!id || (status !== "confirmed" && status !== "failed")) return;
    void queryClient.invalidateQueries({ queryKey: walletKey(orgId) });
    if (announced.current.has(id)) return;
    announced.current.add(id);
    toast(settledTopUpToast(status, amountPaise ?? 0));
  }, [id, status, amountPaise, orgId, queryClient, toast]);
  return (settledId: string) => announced.current.add(settledId);
}

function LowBalance({
  orgId,
  saved,
}: Readonly<{ orgId: string; saved: number | null }>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [amount, setAmount] = useState("");
  useEffect(() => {
    setAmount(saved === null ? "" : String(saved / 100));
  }, [saved]);
  const paise = amount.trim() === "" ? null : Math.round(Number(amount) * 100);
  const valid = paise === null || (Number.isFinite(paise) && paise >= 0);
  const save = useMutation({
    mutationFn: () => saveLowBalanceAlert(orgId, paise),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: walletKey(orgId) });
      toast({
        title: "Saved",
        description:
          paise === null
            ? "We won’t email about a low balance."
            : `We email finance when it falls below ${rupees(paise)}.`,
      });
    },
    onError: (error) =>
      toast({
        title: "Not saved",
        description: refusalText(error),
        variant: "destructive",
      }),
  });
  return (
    <Panel title="Tell us when it runs low" padded>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) save.mutate();
        }}
      >
        <TextField
          className="w-full sm:w-64"
          label="Email finance when it falls below"
          type="number"
          prefix="₹"
          value={amount}
          onChange={setAmount}
        />
        <Button
          type="submit"
          variant="outline"
          className="min-h-10"
          disabled={!valid || paise === saved || save.isPending}
        >
          {save.isPending ? "Saving…" : "Save"}
        </Button>
      </form>
      <p className="mt-3 text-sm text-muted-foreground">
        Leave it empty for no email. We never add money by ourselves.
      </p>
    </Panel>
  );
}

const WHAT_HAPPENED: Record<string, string> = {
  BOOKING: "A session was booked",
  TOPUP: "You added money",
};

export function WalletTab({
  orgId,
  frozen = false,
  orgStatus,
}: Readonly<{ orgId: string; frozen?: boolean; orgStatus?: string }>) {
  const { can } = useOrgRole(orgId);
  const [adding, setAdding] = useState(false);
  const [page, setPage] = useState(1);
  const wallet = useQuery({
    queryKey: [...walletKey(orgId), page],
    queryFn: () => fetchWallet(orgId, page),
    placeholderData: keepPreviousData,
  });
  const pending = wallet.data?.pendingTopUps[0] ?? null;
  const markAnnounced = usePendingTopUp(orgId, pending?.topUpId ?? null);

  if (wallet.isError && !wallet.data) {
    return (
      <ErrorState
        title="We couldn’t load the wallet"
        description="Your money is safe, and this isn’t a zero balance. Check your connection and try again."
        onRetry={() => void wallet.refetch()}
      />
    );
  }
  if (!wallet.data) return <TableSkeleton />;

  const { billingAccount, ledger, meta } = wallet.data;
  const manages = can("billing.manage");
  let blocked: string | null = null;
  if (frozen) blocked = "Adding money is off while we check your balance.";
  else if (orgStatus === "SUSPENDED") {
    blocked = "Adding money is off while the organisation is suspended.";
  } else if (orgStatus === "PENDING_VERIFICATION") {
    blocked = "Adding money opens once we’ve checked your organisation.";
  }

  return (
    <>
      <section className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4 shadow-elevation-1 sm:flex-row sm:items-end sm:justify-between sm:p-5">
        <div>
          <h2 className="font-semibold">In your wallet</h2>
          <p className="mt-1 text-3xl font-semibold tabular-nums tracking-tight">
            {rupees(billingAccount.walletBalancePaise)}
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            {(manages && blocked) || "Each booking takes from it."}
          </p>
        </div>
        {manages && (
          <Button
            className="min-h-10"
            disabled={blocked !== null}
            onClick={() => setAdding(true)}
          >
            Add money
          </Button>
        )}
      </section>
      {pending && (
        <Note>
          <strong className="font-semibold">
            A payment of {rupees(pending.amountPaise)} is still being confirmed.
          </strong>{" "}
          Your balance changes once the bank says yes, usually within a minute.
        </Note>
      )}
      {manages && (
        <LowBalance orgId={orgId} saved={billingAccount.minBalancePaise} />
      )}
      <Panel
        title="Money in and out"
        action={
          <PanelLink
            href={`/dashboard/organization/${orgId}/billing?tab=top-ups`}
          >
            Payments you made
          </PanelLink>
        }
      >
        {ledger.length === 0 ? (
          <EmptyState
            className="px-5"
            title="Nothing yet"
            description="Money you add, bookings and refunds show here."
          />
        ) : (
          <Refreshing when={wallet.isPlaceholderData}>
            <PanelRows>
              {ledger.map((row) => (
                <PanelRow
                  key={row.id}
                  title={
                    WHAT_HAPPENED[row.reason] ?? walletReasonLabel(row.reason)
                  }
                  detail={<ZonedDay at={row.createdAt} withTime />}
                  status={
                    <span className="text-sm font-semibold tabular-nums">
                      {row.deltaPaise < 0 && "−"}
                      {rupees(Math.abs(row.deltaPaise))}
                    </span>
                  }
                />
              ))}
            </PanelRows>
          </Refreshing>
        )}
        {meta.total > meta.perPage && (
          <TablePagination
            className="border-t border-border px-4 py-3 sm:px-5"
            page={meta.page}
            pageSize={meta.perPage}
            total={meta.total}
            onPageChange={setPage}
          />
        )}
      </Panel>
      <AddMoneyDialog
        orgId={orgId}
        open={adding}
        onOpenChange={setAdding}
        onAnnounced={markAnnounced}
      />
    </>
  );
}
