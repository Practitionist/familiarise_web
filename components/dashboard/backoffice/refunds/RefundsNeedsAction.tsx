"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import Link from "next/link";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  callOpsDoor,
  isProposed,
  PROPOSED_TOAST,
} from "@/components/dashboard/backoffice/money/ops-door";
import { TargetCell } from "@/components/dashboard/backoffice/money/TargetCell";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { AllCaughtUp } from "@/components/dashboard/EmptyState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { useToast } from "@/hooks/use-toast";
import { recordDeductionBody } from "@/lib/backoffice/dispute-deduction";
import { OperatorTime } from "@/lib/time/operator-time";

import {
  fetchRefundNeeds,
  REFUND_NEEDS_QUERY_KEY,
  refundActionLabel,
  refundDialogFor,
  type RefundDialogRequest,
  type RefundNeed,
} from "./refund-needs";

function needColumns(basePath: string): ResponsiveColumn<RefundNeed>[] {
  return [
    {
      key: "payer",
      header: "Payer",
      primary: true,
      className: "max-w-[14rem]",
      cell: (item) =>
        item.paymentId && item.target ? (
          <TargetCell
            kind="Payment"
            id={item.paymentId}
            target={item.target}
            basePath={basePath}
          />
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      key: "needs",
      header: "What it needs",
      className: "max-w-xl",
      cell: (item) => (
        <div className="space-y-1">
          <p className="[overflow-wrap:anywhere]">{item.message}</p>
          {item.details && (
            <details className="text-xs text-muted-foreground">
              <summary>Details</summary>
              {item.details}
            </details>
          )}
        </div>
      ),
    },
    {
      key: "waiting",
      header: "Waiting",
      className: "whitespace-nowrap",
      cell: (item) => (
        <>
          {formatDistanceToNow(new Date(item.createdAt))}
          <OperatorTime
            value={item.createdAt}
            className="block text-xs text-muted-foreground"
          />
        </>
      ),
    },
  ];
}

interface NeedActions {
  basePath: string;
  onRefund: (request: RefundDialogRequest) => void;
  onRecordDeduction: (disputeRowId: string) => void;
  onReleaseHold: (holdRef: string) => void;
  onNoCreditOwed: (paymentId: string) => void;
}

/** Every action an item takes, as outline buttons: its case, a refund, a figure, a hold, or its payment. */
function NeedRowActions({
  item,
  actions,
}: Readonly<{ item: RefundNeed; actions: NeedActions }>) {
  const refundLabel = refundActionLabel(item);
  const { disputeRowId, holdRef, paymentId } = item;
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {item.kind === "support-recommendation" && item.caseId && (
        <Button size="sm" variant="outline" asChild>
          <Link href={`${actions.basePath}/support/c_${item.caseId}`}>
            Open case
          </Link>
        </Button>
      )}
      {refundLabel && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => actions.onRefund(refundDialogFor(item))}
        >
          {refundLabel}
        </Button>
      )}
      {disputeRowId && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => actions.onRecordDeduction(disputeRowId)}
        >
          Record the amount taken
        </Button>
      )}
      {item.releasable && holdRef && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => actions.onReleaseHold(holdRef)}
        >
          Release hold
        </Button>
      )}
      {item.creditPlan && paymentId && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => actions.onNoCreditOwed(paymentId)}
        >
          No credit owed
        </Button>
      )}
      {paymentId && (
        <Button size="sm" variant="ghost" asChild>
          <Link href={`${actions.basePath}/payments/${paymentId}`}>
            Open payment
          </Link>
        </Button>
      )}
    </div>
  );
}

/** The table's renderer for an item's actions. */
function needRowActions(actions: NeedActions) {
  return (item: RefundNeed) => <NeedRowActions item={item} actions={actions} />;
}

/** The refunds the automatic paths left for a person: the set the Refunds badge counts. */
export function RefundsNeedsAction({
  onRefund,
}: Readonly<{ onRefund: (request: RefundDialogRequest) => void }>) {
  const { basePath } = useBackofficeCapability();
  // The credit plan an operator is answering "no credit owed" for.
  const [closing, setClosing] = useState<string | null>(null);
  // The paid top-up whose hold an operator is releasing.
  const [releasing, setReleasing] = useState<string | null>(null);
  // The dispute whose deducted figure an operator is recording, and what they typed.
  const [recording, setRecording] = useState<string | null>(null);
  const [takenRupees, setTakenRupees] = useState("");
  const [takenEvidence, setTakenEvidence] = useState("");
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const needs = useQuery({
    queryKey: REFUND_NEEDS_QUERY_KEY,
    queryFn: fetchRefundNeeds,
    staleTime: 30_000,
  });
  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: REFUND_NEEDS_QUERY_KEY });

  const actions: NeedActions = {
    basePath,
    onRefund,
    onRecordDeduction: (disputeRowId) => {
      setTakenRupees("");
      setTakenEvidence("");
      setRecording(disputeRowId);
    },
    onReleaseHold: setReleasing,
    onNoCreditOwed: setClosing,
  };

  return (
    <>
      <ResponsiveTable<RefundNeed>
        columns={needColumns(basePath)}
        rows={needs.data?.items ?? []}
        getRowId={(item) => item.id}
        rowActions={needRowActions(actions)}
        isLoading={needs.isPending && !needs.data}
        error={needs.isError && !needs.data}
        onRetry={() => void needs.refetch()}
        empty={<AllCaughtUp />}
      />
      {releasing !== null && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setReleasing(null)}
          title="Release the top-up's hold"
          description="The top-up is paid. This releases only its own hold; the earnings stay held while anything else holds them."
          confirmLabel="Release hold"
          requireReason={{}}
          onConfirm={async ({ reason }) => {
            await callOpsDoor("/api/admin/earnings/top-up-hold", {
              correlationId: releasing,
              reason,
            });
            toast({ title: "Hold released" });
            refresh();
            setReleasing(null);
          }}
        />
      )}
      {recording !== null && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setRecording(null)}
          title="Record the amount the bank took"
          description="Copy the amount deducted from the gateway's dispute page. The dispute is then settled on it once, and the refund owed goes out less that amount."
          confirmLabel="Record amount"
          requireReason={{}}
          onConfirm={async ({ reason }) => {
            const body = recordDeductionBody({
              rupees: takenRupees,
              evidence: takenEvidence,
              reason: reason ?? "",
            });
            if ("error" in body) throw new Error(body.error);
            const res = await callOpsDoor(
              `/api/admin/disputes/${recording}/deduction`,
              body,
            );
            toast({
              title: isProposed(res) ? PROPOSED_TOAST : "Amount recorded",
            });
            refresh();
            setRecording(null);
          }}
        >
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="taken-rupees">Amount taken (₹)</Label>
              <Input
                id="taken-rupees"
                inputMode="decimal"
                value={takenRupees}
                onChange={(e) => setTakenRupees(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="taken-evidence">Where you read it</Label>
              <Input
                id="taken-evidence"
                value={takenEvidence}
                onChange={(e) => setTakenEvidence(e.target.value)}
                placeholder="Razorpay dashboard, dispute page, amount deducted"
              />
            </div>
          </div>
        </ConfirmDialog>
      )}
      {closing !== null && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setClosing(null)}
          title="No credit owed"
          description="Nothing goes back to the payer. The expert's earnings for this plan are released on the usual hold."
          confirmLabel="Close without credit"
          requireReason={{}}
          onConfirm={async ({ reason }) => {
            await callOpsDoor("/api/admin/refunds/credits/close", {
              paymentId: closing,
              reason,
            });
            toast({ title: "Closed, no credit owed" });
            refresh();
            setClosing(null);
          }}
        />
      )}
    </>
  );
}
