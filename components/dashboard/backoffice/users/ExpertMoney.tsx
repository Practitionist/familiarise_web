"use client";

/**
 * What an expert's money needs from an operator: a frozen payout account and
 * what they owe us. Both doors are an admin's, with a reason and a fresh
 * sign-in.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { ListRow } from "@/components/dashboard/backoffice/record-parts";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Choice, TextField } from "@/components/dashboard/form/fields";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { rupeesToPaise } from "@/lib/backoffice/rupees";
import { formatCurrencyAmount } from "@/utils/formatting";

const INR = "INR";
const BANK_REFERENCE = /^[A-Za-z0-9]{6,35}$/;

export function FrozenPayouts({
  expertProfileId,
  name,
  canLift,
  onDone,
}: Readonly<{
  expertProfileId: string;
  name: string;
  canLift: boolean;
  onDone: () => void;
}>) {
  return (
    <ListRow
      title="Payouts to them are frozen"
      detail="Someone pressed “This wasn’t me” in the email about a new bank account."
      actions={
        canLift ? (
          <ConfirmDialog
            trigger={
              <Button variant="outline" className="min-h-10">
                Unfreeze
              </Button>
            }
            title={`Unfreeze ${name}’s payouts?`}
            description="Do this only after you have talked to them and they confirm the bank account is theirs."
            confirmLabel="Unfreeze"
            requireReason={{ label: "How you checked it was them" }}
            onConfirm={async ({ reason }) => {
              await callOpsDoor("/api/admin/payout-accounts/unfreeze", {
                payee: "EXPERT",
                payeeId: expertProfileId,
                reason,
              });
              onDone();
            }}
          />
        ) : (
          <span className="text-[13px] text-muted-foreground">
            An admin unfreezes
          </span>
        )
      }
    />
  );
}

const debtSchema = z.object({ owedPaise: z.number().int() });

/** What the expert owes us, shown only while they owe something. */
export function ExpertDebtRow({
  expertProfileId,
  name,
  canChange,
}: Readonly<{
  expertProfileId: string;
  name: string;
  canChange: boolean;
}>) {
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  const queryKey = ["expert-debt", expertProfileId];
  const debt = useQuery({
    queryKey,
    queryFn: async () =>
      readListBody(
        await fetch(
          `/api/admin/experts/${encodeURIComponent(expertProfileId)}/debt`,
        ),
        debtSchema,
        "What they owe could not load.",
      ),
  });
  if (debt.isError) {
    return (
      <ListRow
        title="What they owe us could not load"
        actions={
          <Button
            variant="outline"
            className="min-h-10"
            onClick={() => void debt.refetch()}
          >
            Try again
          </Button>
        }
      />
    );
  }
  const owed = debt.data?.owedPaise ?? 0;
  if (owed <= 0) return null;
  return (
    <>
      <ListRow
        title="They owe us"
        detail="Taken from their next payouts."
        meta={
          <span className="font-semibold tabular-nums">
            {formatCurrencyAmount(owed, INR)}
          </span>
        }
        actions={
          canChange ? (
            <Button
              variant="outline"
              className="min-h-10"
              onClick={() => setOpen(true)}
            >
              Change
            </Button>
          ) : undefined
        }
      />
      {open && (
        <DebtDialog
          expertProfileId={expertProfileId}
          name={name}
          owedPaise={owed}
          onClose={() => setOpen(false)}
          onDone={() => void queryClient.invalidateQueries({ queryKey })}
        />
      )}
    </>
  );
}

function DebtDialog({
  expertProfileId,
  name,
  owedPaise,
  onClose,
  onDone,
}: Readonly<{
  expertProfileId: string;
  name: string;
  owedPaise: number;
  onClose: () => void;
  onDone: () => void;
}>) {
  const { toast } = useToast();
  const [kind, setKind] = useState<"repaid" | "forgive" | "">("");
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [receivedOn, setReceivedOn] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // One key per dialog, so a double press records one write-off.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const paise = rupeesToPaise(amount);
  const ready =
    kind !== "" &&
    paise !== null &&
    paise > 0 &&
    paise <= owedPaise &&
    reason.trim().length >= 5 &&
    (kind === "forgive" ||
      (BANK_REFERENCE.test(reference.trim()) && receivedOn !== ""));

  const save = async () => {
    if (!ready || pending) return;
    setPending(true);
    setError(null);
    const base = `/api/admin/experts/${encodeURIComponent(expertProfileId)}/debt`;
    try {
      await callOpsDoor(
        kind === "repaid" ? `${base}/repayments` : `${base}/write-offs`,
        kind === "repaid"
          ? {
              amountPaise: paise,
              bankReference: reference.trim(),
              receivedOn,
              reason: reason.trim(),
            }
          : { amountPaise: paise, idempotencyKey, reason: reason.trim() },
      );
      toast({ title: "Saved" });
      onDone();
      onClose();
    } catch (error_) {
      setError(
        error_ instanceof Error ? error_.message : "That did not go through.",
      );
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader className="text-left">
            <DialogTitle>Change what {name} owes</DialogTitle>
            <DialogDescription>
              They owe {formatCurrencyAmount(owedPaise, INR)}.
            </DialogDescription>
          </DialogHeader>
          <Choice
            legend="What happened"
            value={kind}
            onChange={setKind}
            options={[
              {
                value: "repaid",
                title: "They paid us back",
                detail: "By bank transfer.",
                extra: (
                  <>
                    <TextField
                      label="Bank reference (UTR)"
                      hint="The bank’s reference: 6 to 35 letters or digits."
                      value={reference}
                      onChange={setReference}
                    />
                    <TextField
                      label="Date it arrived"
                      type="date"
                      value={receivedOn}
                      onChange={setReceivedOn}
                    />
                  </>
                ),
              },
              {
                value: "forgive",
                title: "We forgive it",
                detail: "We take the loss. This can’t be undone.",
              },
            ]}
          />
          <TextField
            label="Amount"
            prefix="₹"
            type="number"
            hint={`At most ${formatCurrencyAmount(owedPaise, INR)}.`}
            value={amount}
            onChange={setAmount}
          />
          <div className="space-y-1.5">
            <Label htmlFor="debt-reason">Why</Label>
            <Textarea
              id="debt-reason"
              rows={2}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              At least 5 characters. Kept in the activity log.
            </p>
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="outline"
              className="min-h-10"
              disabled={pending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              className="min-h-10"
              disabled={!ready || pending}
            >
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
