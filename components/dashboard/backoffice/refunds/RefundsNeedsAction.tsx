"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import Link from "next/link";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  Facts,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { TextField } from "@/components/dashboard/form/fields";
import {
  ListPanel,
  ListRow,
  type Line,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { recordDeductionBody } from "@/lib/backoffice/dispute-deduction";
import { formatPerson } from "@/lib/backoffice/person";
import { rupeesToPaise } from "@/lib/backoffice/rupees";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { needsTypedConfirm, TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { formatCurrencyAmount } from "@/utils/formatting";

import {
  answersUnrecordedShare,
  fetchRefundNeeds,
  REFUND_NEEDS_QUERY_KEY,
  refundActionLabel,
  refundDialogFor,
  type RefundDialogRequest,
  type RefundNeed,
  type TransferToRecord,
  transferToRecord,
} from "./refund-needs";
import { TransferSentDialog } from "./TransferSentDialog";

/** What became of money the bank took twice. */
interface ReceivableAnswer {
  ref: string;
  outcome: "RECOVERED" | "WRITTEN_OFF";
}

interface NeedActions {
  basePath: string;
  /** Absent for a viewer who may not record a transfer. */
  onTransferSent?: (transfer: TransferToRecord) => void;
  onRefund: (request: RefundDialogRequest) => void;
  onRecordDeduction: (disputeRowId: string) => void;
  onSettleReceivable: (settle: ReceivableAnswer) => void;
  onReleaseHold: (holdRef: string) => void;
  onNoCreditOwed: (paymentId: string) => void;
  onRefundShare: (item: RefundNeed) => void;
  onNothingOwed: (item: RefundNeed) => void;
}

/** Every action an item takes, as outline buttons: its case, a refund, a figure, a hold, or its payment. */
function NeedRowActions({
  item,
  actions,
}: Readonly<{ item: RefundNeed; actions: NeedActions }>) {
  const refundLabel = refundActionLabel(item);
  const transfer = transferToRecord(item);
  const { disputeRowId, holdRef, paymentId, receivableRef } = item;
  return (
    <>
      {item.kind === "support-recommendation" && item.caseId && (
        <Button variant="outline" asChild>
          <Link href={`${actions.basePath}/support/c_${item.caseId}`}>
            Open the case
          </Link>
        </Button>
      )}
      {refundLabel && (
        <Button
          variant="outline"
          onClick={() => actions.onRefund(refundDialogFor(item))}
        >
          {refundLabel}
        </Button>
      )}
      {disputeRowId && (
        <Button
          variant="outline"
          onClick={() => actions.onRecordDeduction(disputeRowId)}
        >
          Say how much it took
        </Button>
      )}
      {receivableRef && (
        <>
          <Button
            variant="outline"
            onClick={() =>
              actions.onSettleReceivable({
                ref: receivableRef,
                outcome: "RECOVERED",
              })
            }
          >
            It came back
          </Button>
          <Button
            variant="outline"
            onClick={() =>
              actions.onSettleReceivable({
                ref: receivableRef,
                outcome: "WRITTEN_OFF",
              })
            }
          >
            Give up on it
          </Button>
        </>
      )}
      {transfer && actions.onTransferSent && (
        <Button
          variant="outline"
          onClick={() => actions.onTransferSent?.(transfer)}
        >
          I sent it
        </Button>
      )}
      {item.releasable && holdRef && (
        <Button
          variant="outline"
          onClick={() => actions.onReleaseHold(holdRef)}
        >
          Lift the hold
        </Button>
      )}
      {answersUnrecordedShare(item) && (
        <>
          {(item.share?.capPaise ?? 0) > 0 && (
            <Button
              variant="outline"
              onClick={() => actions.onRefundShare(item)}
            >
              Refund what is owed
            </Button>
          )}
          <Button variant="outline" onClick={() => actions.onNothingOwed(item)}>
            Nothing is owed
          </Button>
        </>
      )}
      {item.creditPlan && paymentId && (
        <Button
          variant="outline"
          onClick={() => actions.onNoCreditOwed(paymentId)}
        >
          No credit is owed
        </Button>
      )}
      {paymentId && (
        <Button variant="ghost" asChild>
          <Link href={`${actions.basePath}/payments/${paymentId}`}>
            See the payment
          </Link>
        </Button>
      )}
    </>
  );
}

/** What to send for a share nobody could work out: its figure, what already went back, and the most that may go. */
export function shareRefundLines({ sharePaise, share }: RefundNeed): Line[] {
  const since = share?.refundedSincePaise ?? 0;
  return [
    ["Their share", rupees(sharePaise ?? 0)],
    [
      "Refunded on this payment so far",
      rupees(share?.refundedPaise ?? 0),
      since > 0 && `${rupees(since)} of it after this was noted`,
    ],
    ["Left on the payment", rupees(share?.balancePaise ?? 0)],
    ["The most you can send", rupees(share?.capPaise ?? 0)],
  ];
}

/** Who it is about: the payer, else what the row is. */
function needTitle(item: RefundNeed): string {
  const person = item.target?.person;
  if (person) return formatPerson(person).primary;
  const transfer = transferToRecord(item);
  if (transfer) return transfer.name;
  return item.kind?.startsWith("dispute-")
    ? "An organisation’s payment"
    : "Payment not named";
}

/** The refunds the automatic paths left for a person: the set the Refunds badge counts. */
export function RefundsNeedsAction({
  onRefund,
}: Readonly<{ onRefund: (request: RefundDialogRequest) => void }>) {
  const { basePath, can } = useBackofficeCapability();
  // The credit payment an operator is answering "no credit owed" for.
  const [closing, setClosing] = useState<string | null>(null);
  // The paid top-up whose hold an operator is releasing.
  const [releasing, setReleasing] = useState<string | null>(null);
  // The dispute whose deducted figure an operator is recording, and what they typed.
  const [recording, setRecording] = useState<string | null>(null);
  // The money taken twice an operator is closing, and how.
  const [settling, setSettling] = useState<ReceivableAnswer | null>(null);
  // The transfer an admin is recording as sent.
  const [transferring, setTransferring] = useState<TransferToRecord | null>(
    null,
  );
  const [takenRupees, setTakenRupees] = useState("");
  const [takenEvidence, setTakenEvidence] = useState("");
  // The row left to a person an operator is refunding, as it was clicked, and the rupees typed.
  const [sharingRow, setSharing] = useState<RefundNeed | null>(null);
  const [shareRupees, setShareRupees] = useState("");
  // The row left to a person an operator is answering "nothing owed".
  const [nothingOwed, setNothingOwed] = useState<RefundNeed | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const needs = useQuery({
    queryKey: REFUND_NEEDS_QUERY_KEY,
    queryFn: fetchRefundNeeds,
    staleTime: 30_000,
  });
  // The dialog follows the list, so its figures are the last ones read.
  const sharing =
    needs.data?.items.find((item) => item.id === sharingRow?.id) ?? sharingRow;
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
    onSettleReceivable: setSettling,
    onTransferSent: can("payouts.manage") ? setTransferring : undefined,
    onReleaseHold: setReleasing,
    onNoCreditOwed: setClosing,
    // Nothing is preset: the row's figure does not net the refunds it lists, which a person sizes.
    onRefundShare: (item) => {
      setShareRupees("");
      setSharing(item);
      refresh();
    },
    onNothingOwed: setNothingOwed,
  };
  const sharePaise = rupeesToPaise(shareRupees);
  const items = needs.data?.items ?? [];

  return (
    <>
      <ListPanel
        title={
          <>
            Needs you{" "}
            {items.length > 0 && (
              <span className="ml-2 font-normal tabular-nums text-muted-foreground">
                {items.length}
              </span>
            )}
          </>
        }
        loading={needs.isPending}
        failed={needs.isError && !needs.data}
        onRetry={() => void needs.refetch()}
        errorTitle="The refunds left for you could not be loaded"
        isEmpty={items.length === 0}
        empty={
          <EmptyState
            title="Nothing is stuck"
            description="Refunds are going out by themselves."
          />
        }
      >
        {items.map((item) => (
          <ListRow
            roomy
            key={item.id}
            title={needTitle(item)}
            detail={
              <>
                {item.target?.booking && (
                  <span className="block">
                    {SESSION_TYPE_LABEL[item.target.booking.type]}:{" "}
                    {item.target.booking.title}
                  </span>
                )}
                <span className="block text-foreground">{item.message}</span>
                {item.details && (
                  <span className="block font-mono text-xs">
                    {item.details}
                  </span>
                )}
                <span className="block">
                  Waited {formatDistanceToNow(new Date(item.createdAt))}, since{" "}
                  <OperatorTime value={item.createdAt} />
                </span>
              </>
            }
            actions={<NeedRowActions item={item} actions={actions} />}
          />
        ))}
      </ListPanel>
      {releasing !== null && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setReleasing(null)}
          title="Lift the hold on this pay?"
          description="The extra refund is paid, so its own hold can end. The pay stays held while anything else holds it. No money moves now."
          confirmLabel="Lift the hold"
          requireReason={{}}
          onConfirm={async ({ reason }) => {
            await callOpsDoor("/api/admin/earnings/top-up-hold", {
              correlationId: releasing,
              reason,
            });
            toast({ title: "Hold lifted" });
            refresh();
            setReleasing(null);
          }}
        />
      )}
      {settling !== null && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setSettling(null)}
          title={
            settling.outcome === "RECOVERED"
              ? "Did Razorpay return this money?"
              : "Give up on this money?"
          }
          description={
            settling.outcome === "RECOVERED"
              ? "Check that the whole amount is back in Razorpay first. This closes it in our books."
              : "We take the loss for the whole amount, and the expert pays nothing."
          }
          confirmLabel={
            settling.outcome === "RECOVERED" ? "It came back" : "Give up on it"
          }
          warning="This can’t be changed after."
          requireReason={{}}
          onConfirm={async ({ reason }) => {
            // A refusal can mean someone answered first, so the list is read again either way.
            await callOpsDoor("/api/admin/gateway-receivables", {
              ...settling,
              reason,
            }).finally(refresh);
            toast({
              title:
                settling.outcome === "RECOVERED"
                  ? "Marked as returned"
                  : "Closed as our loss",
            });
            setSettling(null);
          }}
        />
      )}
      {transferring !== null && (
        <TransferSentDialog
          transfer={transferring}
          onClose={() => setTransferring(null)}
          onSettled={refresh}
        />
      )}
      {recording !== null && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setRecording(null)}
          title="How much did the bank take?"
          description="Copy the amount deducted from the dispute’s page in Razorpay. The dispute is settled on it once, and the refund still owed goes out less that amount."
          confirmLabel="Save the amount"
          warning="The refund starts by itself once you save this. Neither can be changed after."
          requireReason={{}}
          onConfirm={async ({ reason }) => {
            const body = recordDeductionBody({
              rupees: takenRupees,
              evidence: takenEvidence,
              reason: reason ?? "",
            });
            if ("error" in body) throw new Error(body.error);
            await callOpsDoor(
              `/api/admin/disputes/${recording}/deduction`,
              body,
            );
            toast({ title: "Amount recorded" });
            refresh();
            setRecording(null);
          }}
        >
          <div className="space-y-3">
            <TextField
              id="taken-rupees"
              label="Amount taken (₹)"
              inputMode="decimal"
              value={takenRupees}
              onChange={setTakenRupees}
            />
            <TextField
              id="taken-evidence"
              label="Where you read it"
              value={takenEvidence}
              onChange={setTakenEvidence}
              placeholder="Razorpay, dispute page, amount deducted"
            />
          </div>
        </ConfirmDialog>
      )}
      {sharing !== null && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setSharing(null)}
          wide
          title={`Refund ${needTitle(sharing)} what is still owed?`}
          description="Send their share, less anything already refunded for it, whether before or after this was noted. Pressing twice sends it once."
          confirmLabel={
            sharePaise
              ? `Refund ${formatCurrencyAmount(sharePaise, "INR")}`
              : "Refund"
          }
          tone="destructive"
          requireReason={{}}
          requireTyped={
            sharePaise !== null && needsTypedConfirm(sharePaise)
              ? TYPED_CONFIRM_WORDS.refund
              : undefined
          }
          confirmFor={`${sharing.id}:${sharePaise}`}
          warning="The money goes back to the person who paid. This can’t be undone."
          onConfirm={async ({ reason, typed }) => {
            if (sharePaise === null || sharePaise <= 0) {
              throw new Error(
                "Enter the amount in rupees, like 3000 or 3000.50.",
              );
            }
            // A refusal can mean the payment moved on, so the list is read again either way.
            await callOpsDoor("/api/admin/refunds/unrecorded-share", {
              rowId: sharing.id,
              paymentId: sharing.paymentId,
              amountPaise: sharePaise,
              reason,
              confirm: typed,
            }).finally(refresh);
            toast({ title: "The refund is on its way" });
            setSharing(null);
          }}
        >
          <Facts items={shareRefundLines(sharing)} />
          <TextField
            id="share-rupees"
            label="Amount still owed (₹)"
            inputMode="decimal"
            value={shareRupees}
            onChange={setShareRupees}
          />
        </ConfirmDialog>
      )}
      {nothingOwed !== null && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setNothingOwed(null)}
          title="Is nothing more owed?"
          description="No money moves. This closes with your reason, which stays with the payment. Only use it when the refunds already on the payment cover what this asks for."
          confirmLabel="Close, nothing owed"
          requireReason={{}}
          onConfirm={async ({ reason }) => {
            await callOpsDoor("/api/admin/refunds/unrecorded-share/close", {
              rowId: nothingOwed.id,
              paymentId: nothingOwed.paymentId,
              reason,
            });
            toast({ title: "Closed, nothing owed" });
            refresh();
            setNothingOwed(null);
          }}
        />
      )}
      {closing !== null && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setClosing(null)}
          title="Is no credit owed?"
          description="This closes every credit return still open on the payment, not only this one. Nothing goes back to the person who paid, and the expert’s pay held for it becomes payable after its usual wait."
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
