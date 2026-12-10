"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";

import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { humanizeEnum } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";

import {
  MIN_AUDIT_REASON_LENGTH,
  deriveCreditState,
  fmtDate,
  sendReferralAction,
  type ReferralCreditItem,
} from "./referral-shared";

type CreditDialogProps = Readonly<{
  credit: ReferralCreditItem;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}>;

/** Admin only: zeroes a credit's unused balance, with a reason. */
export function ReverseCreditDialog({
  credit,
  open,
  onOpenChange,
}: CreditDialogProps) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const reverseMutation = useMutation({
    mutationFn: (auditReason: string) =>
      sendReferralAction(
        `/api/admin/referrals/credits/${credit.id}/reverse`,
        "POST",
        { reason: auditReason },
        "Failed to reverse credit",
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin-referral-credits"] });
      setReason("");
      setError(null);
      onOpenChange(false);
    },
    onError: (err: Error) => setError(err.message),
  });

  const handleConfirm = () => {
    setError(null);
    const trimmed = reason.trim();
    if (trimmed.length < MIN_AUDIT_REASON_LENGTH) {
      setError("Reason must be at least 5 characters.");
      return;
    }
    reverseMutation.mutate(trimmed);
  };

  return (
    <ResponsiveModal open={open} onOpenChange={onOpenChange}>
      <ResponsiveModalContent className="sm:max-w-md">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>Reverse unused credit</ResponsiveModalTitle>
        </ResponsiveModalHeader>

        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            This removes the unused{" "}
            <strong className="text-foreground">
              {formatCurrencyAmount(
                credit.remainingAmountPaise,
                credit.currency,
              )}
            </strong>{" "}
            from{" "}
            <strong className="text-foreground">
              {credit.user.email || credit.user.name || credit.userId}
            </strong>
            . The{" "}
            {formatCurrencyAmount(credit.usedAmountPaise, credit.currency)}{" "}
            already spent on payments stays spent.
          </p>

          <div className="space-y-1.5">
            <Label htmlFor="reverse-reason">Reason *</Label>
            <Input
              id="reverse-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Duplicate grant"
            />
          </div>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>

        <ResponsiveModalFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={handleConfirm}
            disabled={reverseMutation.isPending}
          >
            {reverseMutation.isPending ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" /> Reversing…
              </>
            ) : (
              "Reverse unused balance"
            )}
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

function DetailRow({
  label,
  children,
}: Readonly<{ label: string; children: React.ReactNode }>) {
  return (
    <div className="flex justify-between gap-4 py-2">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}

function CreditUsages({ credit }: Readonly<{ credit: ReferralCreditItem }>) {
  if (credit.usages.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        This credit has not been spent on a payment.
      </p>
    );
  }
  return (
    <div className="divide-y rounded-md border">
      {credit.usages.map((u) => (
        <div
          key={u.id}
          className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
        >
          <div className="min-w-0">
            <CopyId value={u.paymentId} label="Payment ID" />
            <p className="text-muted-foreground">{fmtDate(u.createdAt)}</p>
          </div>
          <div className="text-right">
            <p className="font-semibold">
              {formatCurrencyAmount(u.amountPaise, credit.currency)}
            </p>
            {u.restoredAmountPaise > 0 && (
              <p className="text-muted-foreground">
                Restored{" "}
                {formatCurrencyAmount(u.restoredAmountPaise, credit.currency)}
              </p>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/** One credit in full, with the payments it was spent on. */
export function CreditDetailDialog({
  credit,
  open,
  onOpenChange,
}: CreditDialogProps) {
  const money = (paise: number) => formatCurrencyAmount(paise, credit.currency);
  return (
    <ResponsiveModal open={open} onOpenChange={onOpenChange}>
      <ResponsiveModalContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>Referral credit</ResponsiveModalTitle>
        </ResponsiveModalHeader>

        <div className="space-y-4">
          <div className="divide-y rounded-md border px-3 text-sm">
            <DetailRow label="State">
              <StatusBadge {...deriveCreditState(credit)} />
            </DetailRow>
            <DetailRow label="User">
              <span className="font-medium">
                {credit.user.name || "—"}{" "}
                {credit.user.email ? `(${credit.user.email})` : ""}
              </span>
            </DetailRow>
            <DetailRow label="Source">
              <Badge variant="outline">{humanizeEnum(credit.source)}</Badge>
            </DetailRow>
            <DetailRow label="Granted">{money(credit.amountPaise)}</DetailRow>
            <DetailRow label="Used">{money(credit.usedAmountPaise)}</DetailRow>
            <DetailRow label="Remaining">
              <span className="font-semibold">
                {money(credit.remainingAmountPaise)}
              </span>
            </DetailRow>
            <DetailRow label="Issued on">{fmtDate(credit.createdAt)}</DetailRow>
            <DetailRow label="Expires on">
              {credit.expiresAt ? fmtDate(credit.expiresAt) : "No expiry"}
            </DetailRow>
            {credit.reason && (
              <DetailRow label="Why it was issued">{credit.reason}</DetailRow>
            )}
            {credit.reversedAt && (
              <DetailRow label="Reversed on">
                {fmtDate(credit.reversedAt)}
              </DetailRow>
            )}
            {credit.reversedAt && credit.reversedReason && (
              <DetailRow label="Why it was reversed">
                {credit.reversedReason}
              </DetailRow>
            )}
          </div>

          <div className="space-y-2">
            <h4 className="text-sm font-semibold">
              Payments it was spent on ({credit.usages.length})
            </h4>
            <CreditUsages credit={credit} />
          </div>
        </div>

        <ResponsiveModalFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
