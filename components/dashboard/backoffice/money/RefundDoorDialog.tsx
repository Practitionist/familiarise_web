"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { isId } from "@/schemas/common/id";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { rupeesToPaise } from "@/lib/backoffice/rupees";
import { refundableBalancePaise } from "@/lib/payments/refundable-balance";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";
import type { PaymentDetail } from "@/types/payments";
import { formatCurrencyAmount } from "@/utils/formatting";
import { useToast } from "@/hooks/use-toast";
import type { RefundPurposeChoice } from "@/schemas/refund-purpose";
import { RefundPurposeField } from "../RefundPurposeField";
import { callOpsDoor } from "./ops-door";
import { DownloadEvidence } from "./DownloadEvidence";

export type RefundDoor = "issue" | "override" | "credits";

/** What this hand refund did to the payment's owed refund: fully settled, or reduced and still retrying. */
const settledOwedAnswer = z.object({
  result: z.object({ settledOwed: z.object({ note: z.string() }) }),
});

const REFUND_WARNING =
  "This sends money back to the buyer the way they paid. A refund cannot be undone.";

const COPY: Record<
  RefundDoor,
  { title: string; description: string; confirm: string; warning: string }
> = {
  issue: {
    title: "Issue a refund",
    description:
      "Enter an amount, or tick the full refund to return everything still refundable on this payment.",
    confirm: "Refund",
    warning: REFUND_WARNING,
  },
  override: {
    title: "Override the refund amount",
    description:
      "The cancellation quote, with every notice tier replaced by this percentage.",
    confirm: "Refund at this tier",
    warning: REFUND_WARNING,
  },
  credits: {
    title: "Give the sessions back as credit",
    description:
      "For a class seat paid in credits. While the seat is live, only sessions the host cancelled and did not make up; once it is released, any undelivered session.",
    confirm: "Return credits",
    warning:
      "The sessions go back to the buyer as credit at once. This cannot be undone from here.",
  },
};

const INVALIDATE = [
  ["admin-refunds"],
  ["money-refund-needs"],
  ["class-series"],
];

async function fetchPayment(id: string): Promise<PaymentDetail> {
  const res = await fetch(`/api/admin/payments/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error("Payment not found");
  return res.json() as Promise<PaymentDetail>;
}

/**
 * The three admin refund doors behind one dialog, opened empty from the
 * Refunds tab or pre-filled from a payment or a class seat.
 *
 * The refundable remainder is shown, a full refund is a ticked box ("Full
 * refund of ₹X") and never a blank amount, and a refund at or above the
 * threshold needs a typed confirmation.
 */
export function RefundDoorDialog({
  door,
  presetPaymentId,
  presetOccurrenceId,
  presetAmountRupees,
  presetTopUpRef,
  onClose,
}: Readonly<{
  door: RefundDoor | null;
  presetPaymentId?: string;
  /** A held-seat item: the refund is keyed to this session. */
  presetOccurrenceId?: string;
  presetAmountRupees?: string;
  /** A held top-up's row: the refund records that it pays this top-up. */
  presetTopUpRef?: string;
  onClose: () => void;
}>) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [paymentId, setPaymentId] = useState(presetPaymentId ?? "");
  const [value, setValue] = useState(presetAmountRupees ?? "");
  const [full, setFull] = useState(false);
  const [purpose, setPurpose] = useState<RefundPurposeChoice | null>(null);
  const id = (presetPaymentId ?? paymentId).trim();
  // One key per set of inputs: a double-click or a retry of the same refund
  // reuses it, while a corrected payment or amount is a new refund.
  const inputs = `${door}|${id}|${full ? "full" : value}|${purpose ?? ""}`;
  const [keyed, setKeyed] = useState(() => ({
    inputs,
    // Random v4, not newId(): an idempotency key.
    key: globalThis.crypto.randomUUID(),
  }));
  if (keyed.inputs !== inputs) {
    // Random v4, not newId(): an idempotency key.
    setKeyed({ inputs, key: globalThis.crypto.randomUUID() });
  }
  const idempotencyKey = keyed.key;

  const payment = useQuery({
    queryKey: ["refund-door-payment", id],
    queryFn: () => fetchPayment(id),
    enabled: door !== null && door !== "credits" && isId(id),
    staleTime: 10_000,
    retry: false,
  });
  if (!door) return null;

  const copy = COPY[door];
  const p = payment.data;
  const remainder = p ? refundableBalancePaise(Number(p.amountPaise), p) : null;
  const money = (paise: number) =>
    formatCurrencyAmount(paise, p?.currency ?? "INR");
  // An amount on a plan that pays no named session or top-up says what it is for.
  const asksPurpose =
    p?.appointment?.appointmentType === "MENTORSHIP" &&
    (door === "override" || (door === "issue" && !full)) &&
    !presetOccurrenceId &&
    !presetTopUpRef;
  const num = Number(value);
  const paise = rupeesToPaise(value);

  // The amount the typed confirmation is judged on: the entered amount, the
  // remainder for a full refund, and the remainder as the ceiling of a tier.
  let atStakePaise = 0;
  if (door === "issue") atStakePaise = full ? (remainder ?? 0) : (paise ?? 0);
  if (door === "override") atStakePaise = remainder ?? 0;
  const typed = typedWordFor(TYPED_CONFIRM_WORDS.refund, atStakePaise);
  // The word confirms exactly what is sent: every submitted input and the amount shown.
  const confirmFor = JSON.stringify([
    inputs,
    presetOccurrenceId ?? null,
    presetTopUpRef ?? null,
    atStakePaise,
  ]);

  // A full issue-refund or an override tier is judged
  // against `remainder`; while it's unknown (still loading, or the lookup
  // failed) the typed-confirm threshold above silently reads as ₹0, so fail
  // closed here instead of letting either submit unchecked.
  const remainderUnknownError = (): string | null => {
    if (remainder !== null) return null;
    return payment.isError
      ? "Couldn't look up this payment. Try again."
      : "Waiting for the payment to load.";
  };

  const purposeError = (): string | null =>
    asksPurpose && !purpose ? "Say what this refund is for." : null;

  const validationError = (): string | null => {
    if (!id) return "Enter the payment id.";
    if (door === "issue") {
      if (full) return remainderUnknownError();
      if (!paise || paise <= 0)
        return "Enter an amount, or tick the full refund.";
      if (remainder !== null && paise > remainder)
        return `At most ${money(remainder)} is still refundable.`;
      return purposeError();
    }
    if (door === "override")
      return (
        remainderUnknownError() ??
        (value !== "" && num >= 0 && num <= 100
          ? purposeError()
          : "Enter a percentage from 0 to 100.")
      );
    return Number.isInteger(num) && num >= 1
      ? null
      : "Enter a whole number of sessions.";
  };

  const body = (): Record<string, unknown> => {
    const session = presetOccurrenceId
      ? { occurrenceId: presetOccurrenceId }
      : {};
    const topUp = presetTopUpRef ? { paysTopUp: presetTopUpRef } : {};
    const saysFor = asksPurpose && purpose ? { purpose } : {};
    if (door === "issue")
      // A full refund returns more than one top-up, so it names none.
      return full
        ? { paymentId: id, ...session }
        : {
            paymentId: id,
            amountPaise: paise,
            ...session,
            ...topUp,
            ...saysFor,
          };
    if (door === "override")
      return { paymentId: id, tierOverridePct: num, ...saysFor };
    return { paymentId: id, sessions: Math.round(num) };
  };
  const valueLabel = {
    issue: "Amount in rupees",
    override: "Refund percentage (0–100)",
    credits: "Sessions to return",
  }[door];

  return (
    <ConfirmDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={copy.title}
      description={copy.description}
      confirmLabel={
        door === "issue" && full && remainder !== null
          ? `Full refund of ${money(remainder)}`
          : copy.confirm
      }
      tone="destructive"
      requireReason={{}}
      requireTyped={typed}
      confirmFor={confirmFor}
      warning={copy.warning}
      onConfirm={async ({ reason, typed: confirm }) => {
        const problem = validationError();
        if (problem) throw new Error(problem);
        const result = await callOpsDoor(
          door === "credits"
            ? "/api/admin/refunds/credits"
            : "/api/admin/refunds/issue",
          {
            ...body(),
            idempotencyKey,
            reason,
            ...(confirm ? { confirm } : {}),
          },
        );
        const settled = settledOwedAnswer.safeParse(result);
        toast({
          title: "Done — the refund is on its way",
          ...(settled.success && {
            description: settled.data.result.settledOwed.note,
          }),
        });
        for (const key of INVALIDATE)
          void queryClient.invalidateQueries({ queryKey: key });
        onClose();
      }}
    >
      {presetPaymentId ? (
        <p className="text-sm text-muted-foreground">
          Payment {presetPaymentId}
        </p>
      ) : (
        <div className="space-y-1.5">
          <Label htmlFor="door-payment">Payment id</Label>
          <Input
            id="door-payment"
            value={paymentId}
            onChange={(e) => setPaymentId(e.target.value)}
          />
        </div>
      )}
      {door !== "credits" && remainder !== null && (
        <p className="text-sm">
          Still refundable:{" "}
          <span className="font-medium tabular-nums">{money(remainder)}</span>{" "}
          of {money(Number(p?.amountPaise ?? 0))}
        </p>
      )}
      {door !== "credits" && p?.digitalProductPurchase && (
        <DownloadEvidence purchase={p.digitalProductPurchase} />
      )}
      {door !== "credits" && payment.isError && (
        <p className="text-sm text-destructive">
          No payment with this id was found.
        </p>
      )}
      {door === "issue" && (
        <div className="flex items-center gap-2">
          <Checkbox
            id="door-full"
            checked={full}
            onCheckedChange={(c) => setFull(c === true)}
          />
          <Label htmlFor="door-full">
            {remainder === null
              ? "Full refund of everything still refundable"
              : `Full refund of ${money(remainder)}`}
          </Label>
        </div>
      )}
      {!(door === "issue" && full) && (
        <div className="space-y-1.5">
          <Label htmlFor="door-value">{valueLabel}</Label>
          <Input
            id="door-value"
            inputMode="decimal"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </div>
      )}
      {asksPurpose && (
        <RefundPurposeField value={purpose} onChange={setPurpose} />
      )}
    </ConfirmDialog>
  );
}
