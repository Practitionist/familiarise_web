"use client";

import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { usePaymentView } from "@/hooks/usePaymentView";
import { refundDetailLines } from "@/lib/appointments/payment-display";
import {
  paymentViewHeaders,
  type PaymentViewRequest,
} from "@/lib/backoffice/payment-view-request";
import { rupeesToPaise } from "@/lib/backoffice/rupees";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";
import {
  fundingRailForIntent,
  REFUND_RETURNED_TO,
  type RefundReturnedTo,
} from "@/lib/payments/funding-rail";
import { refundableBalancePaise } from "@/lib/payments/refundable-balance";
import { formatOperatorInstant } from "@/lib/time/operator-zone";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";
import { isId } from "@/schemas/common/id";
import type { RefundPurposeChoice } from "@/schemas/refund-purpose";
import type { PaymentDetail } from "@/types/payments";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

import { RefundPurposeField } from "../RefundPurposeField";
import { DownloadEvidence } from "./DownloadEvidence";
import { Facts } from "./money-parts";
import {
  Choice,
  type ChoiceOption,
  TextField,
} from "@/components/dashboard/form/fields";
import { useDoor } from "./ops-door";

export type RefundDoor = "issue" | "override" | "credits";
/** How much goes back: everything left, a typed amount, or a percentage of what cancelling gives. */
type HowMuch = "full" | "amount" | "share";

/** What this hand refund did to the payment's owed refund: fully settled, or reduced and still retrying. */
const settledOwedAnswer = z.object({
  result: z.object({ settledOwed: z.object({ note: z.string() }) }),
});

const INVALIDATE = [
  ["admin-refunds"],
  ["money-refund-needs"],
  ["class-series"],
  ["refund-door-payment"],
];

const GOES_TO: Record<RefundReturnedTo, string> = {
  BANK: "the card, bank or UPI they paid with",
  ORGANISATION: "the organisation that paid",
  CREDITS: "their credits",
};

async function fetchPayment(
  id: string,
  view: PaymentViewRequest,
): Promise<PaymentDetail> {
  const res = await fetch(`/api/admin/payments/${encodeURIComponent(id)}`, {
    headers: paymentViewHeaders(view),
  });
  if (!res.ok) throw new Error("Payment not found");
  return res.json() as Promise<PaymentDetail>;
}

/** What was paid, for what and when, what went back already, and what is left. */
function paymentLine(p: PaymentDetail, leftPaise: number): string {
  const money = (paise: number) =>
    formatCurrencyAmountDroppingZeroFraction(paise, p.currency);
  const paid = Number((p.memberPays ?? p).amountPaise);
  const bought = p.booking
    ? `${SESSION_TYPE_LABEL[p.booking.type]}: ${p.booking.title}`
    : p.digitalProductPurchase?.product.title;
  const forWhat = bought ? ` for ${bought}` : "";
  const back = paid - leftPaise;
  return [
    `${money(paid)} paid on ${formatOperatorInstant(p.createdAt, "date")}${forWhat}.`,
    back > 0
      ? `${money(back)} is already returned or taken back, so ${money(leftPaise)} is left.`
      : "None of it has gone back.",
  ].join(" ");
}

/** Whose pay the refund comes out of; goodwill is always ours. */
function bornBy(
  p: PaymentDetail,
  purpose: RefundPurposeChoice | null,
): string | null {
  if (purpose === "GOODWILL")
    return "We do. Nothing comes off anyone’s pay, unless this uses up money a later refund owes or gives back everything, which ends the booking: the expert then keeps only the sessions already held";
  const experts = [
    ...new Set((p.earnings ?? []).map((e) => e.expert.name ?? e.expert.email)),
  ];
  if (experts.length === 0) return null;
  return `The share of ${experts.join(" and ")} comes off their pay, or off a later payout if they were already paid`;
}

/**
 * The admin refund doors behind one dialog, opened empty from Refunds or
 * pre-filled from a payment or a class seat. It says who gets how much, the
 * way it goes back and what cannot be undone; nothing is chosen in advance.
 */
export function RefundDoorDialog(
  props: Readonly<{
    door: RefundDoor | null;
    presetPaymentId?: string;
    /** A held-seat item: the refund is keyed to this session. */
    presetOccurrenceId?: string;
    presetAmountRupees?: string;
    /** A held top-up's row: the refund records that it pays this top-up. */
    presetTopUpRef?: string;
    /** The open payment page it stands on: the same open, so the dialog's read is not logged again. */
    openedBy?: PaymentViewRequest;
    onClose: () => void;
  }>,
) {
  const { door } = props;
  if (!door) return null;
  return door === "credits" ? (
    <CreditsDialog {...props} />
  ) : (
    <MoneyDialog {...props} door={door} />
  );
}

/** One key per set of inputs: a retry of the same refund reuses it, while a corrected one is a new refund. */
function useKeyFor(inputs: string): string {
  const [keyed, setKeyed] = useState(() => ({
    inputs,
    // Random v4, not newId(): an idempotency key.
    key: globalThis.crypto.randomUUID(),
  }));
  if (keyed.inputs !== inputs) {
    // Random v4, not newId(): an idempotency key.
    setKeyed({ inputs, key: globalThis.crypto.randomUUID() });
  }
  return keyed.key;
}

function PaymentNumberField({
  value,
  onChange,
  problem,
}: Readonly<{
  value: string;
  onChange: (value: string) => void;
  problem?: string | null;
}>) {
  const id = useId();
  return (
    <TextField
      id={id}
      label="Payment number"
      value={value}
      onChange={onChange}
      hint="The record number on the payment’s page."
      problem={problem}
    />
  );
}

function CreditsDialog({
  presetPaymentId,
  presetAmountRupees,
  onClose,
}: Readonly<{
  presetPaymentId?: string;
  presetAmountRupees?: string;
  onClose: () => void;
}>) {
  const id = useId();
  const door = useDoor(INVALIDATE);
  const [typedPayment, setTypedPayment] = useState("");
  const [sessions, setSessions] = useState(presetAmountRupees ?? "");
  const paymentId = (presetPaymentId ?? typedPayment).trim();
  const count = Number(sessions);
  const whole = Number.isInteger(count) && count >= 1;
  const idempotencyKey = useKeyFor(`credits|${paymentId}|${sessions}`);
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Give the sessions back as credit"
      description="For a class seat paid with credits. While the seat is live, only sessions the host cancelled and did not make up can go back. Once it is released, any session not held can."
      confirmLabel={
        whole && count > 1 ? `Give ${count} sessions back` : "Give it back"
      }
      tone="destructive"
      canConfirm={paymentId !== "" && whole}
      requireReason={{}}
      warning="The sessions go back as credit at once, and no money moves. This can’t be undone from here."
      onConfirm={async ({ reason }) => {
        await door(
          "/api/admin/refunds/credits",
          { paymentId, sessions: count, idempotencyKey, reason },
          "The sessions are back as credit",
        );
      }}
    >
      {!presetPaymentId && (
        <PaymentNumberField value={typedPayment} onChange={setTypedPayment} />
      )}
      <TextField
        id={`${id}-sessions`}
        label="Sessions to give back"
        inputMode="numeric"
        value={sessions}
        onChange={setSessions}
        problem={
          sessions !== "" && !whole ? "Enter a whole number of sessions." : null
        }
      />
    </ConfirmDialog>
  );
}

const besideSchema = z.object({
  memberRefundPaise: z.number(),
  memberCancelledPaise: z.number(),
});

/** What a member's own payment for a session past the limit gives back beside an organisation's refund; "" when nothing. */
function useBeside(
  p: PaymentDetail | undefined,
  refund: {
    how: HowMuch | null;
    paise: number | null;
    percent: number;
    percentOk: boolean;
    purpose: RefundPurposeChoice | null;
  },
): string {
  const { how, paise, percent, percentOk, purpose } = refund;
  const query = new URLSearchParams(p && { paymentId: p.id });
  if (how === "amount") query.set("amountPaise", String(paise));
  if (how === "share") query.set("tierOverridePct", String(percent));
  if (how !== "full" && purpose) query.set("purpose", purpose);
  const isReady =
    how === "full" ||
    (how === "amount" && (paise ?? 0) > 0) ||
    (how === "share" && percentOk);
  const { data } = useQuery({
    queryKey: ["refund-door-payment", p?.id, "beside", query.toString()],
    queryFn: async () => {
      const res = await fetch(`/api/admin/refunds/issue?${query}`);
      if (!res.ok) throw new Error("Not priced");
      return besideSchema.parse(await res.json());
    },
    enabled:
      isReady &&
      !!p &&
      !p.memberPays &&
      fundingRailForIntent(p.paymentIntent) === "INTERNAL",
    staleTime: 10_000,
    retry: false,
  });
  return data && p
    ? refundDetailLines({ ...data, currency: p.currency }, "learner").trim()
    : "";
}

/** Only a call or a mentorship has the cancellation sum a percentage applies to. */
const PRICED_BY_CANCELLING = new Set(["CONSULTATION", "MENTORSHIP"]);

function MoneyDialog({
  door,
  presetPaymentId,
  presetOccurrenceId,
  presetAmountRupees,
  presetTopUpRef,
  openedBy,
  onClose,
}: Readonly<{
  door: Exclude<RefundDoor, "credits">;
  presetPaymentId?: string;
  presetOccurrenceId?: string;
  presetAmountRupees?: string;
  presetTopUpRef?: string;
  openedBy?: PaymentViewRequest;
  onClose: () => void;
}>) {
  const fieldId = useId();
  const ownView = usePaymentView();
  const view = openedBy ?? ownView;
  const callDoor = useDoor(INVALIDATE);
  const [typedPayment, setTypedPayment] = useState("");
  let start: HowMuch | null = presetAmountRupees ? "amount" : null;
  if (door === "override") start = "share";
  const [how, setHow] = useState<HowMuch | null>(start);
  const [value, setValue] = useState(presetAmountRupees ?? "");
  const [purpose, setPurpose] = useState<RefundPurposeChoice | null>(null);
  const id = (presetPaymentId ?? typedPayment).trim();
  const inputs = `${how}|${id}|${how === "full" ? "" : value}|${purpose ?? ""}`;
  const idempotencyKey = useKeyFor(inputs);

  const payment = useQuery({
    queryKey: ["refund-door-payment", id, view.viewId],
    queryFn: () => fetchPayment(id, view),
    enabled: isId(id),
    staleTime: 10_000,
    retry: false,
  });
  const p = payment.data;
  // What the refund is taken from: the payment, or the member's own where they pay all of the booking.
  const source = p?.memberPays ?? p;
  const remainder = source
    ? refundableBalancePaise(Number(source.amountPaise), source)
    : null;
  const money = (paise: number) =>
    formatCurrencyAmountDroppingZeroFraction(paise, p?.currency ?? "INR");
  const paise = rupeesToPaise(value);
  const percent = Number(value);
  const percentOk = value !== "" && percent >= 0 && percent <= 100;
  const presetSession = Boolean(presetOccurrenceId ?? presetTopUpRef);
  // An amount on a plan that pays no named session or top-up says what it is for.
  const asksPurpose =
    p?.appointment?.appointmentType === "MENTORSHIP" &&
    (how === "amount" || how === "share") &&
    !presetSession;

  const beside = useBeside(p, {
    how,
    paise,
    percent,
    percentOk,
    purpose: asksPurpose ? purpose : null,
  });

  // The amount the typed word is judged on; a percentage is at most everything left.
  let atStakePaise = 0;
  if (how === "amount") atStakePaise = paise ?? 0;
  else if (how) atStakePaise = remainder ?? 0;
  const typed = typedWordFor(TYPED_CONFIRM_WORDS.refund, atStakePaise);
  // The word confirms exactly what is sent: every submitted input and the amount shown.
  const confirmFor = JSON.stringify([
    inputs,
    presetOccurrenceId ?? null,
    presetTopUpRef ?? null,
    atStakePaise,
  ]);

  const problem = (): string | null => {
    if (!id) return "Enter the payment number.";
    if (p?.memberPays?.awaitsMember)
      return "The learner has not paid their extra charge yet, so there is nothing to give back. Cancel the booking instead.";
    // Judged against what is left, so it waits until that is known instead of reading as ₹0.
    if (how !== "amount" && remainder === null)
      return payment.isError
        ? "This payment could not be looked up. Try again."
        : "Waiting for the payment to load.";
    if (how === "amount" && (!paise || paise <= 0))
      return "Enter an amount in rupees, like 500 or 500.50.";
    if (how === "amount" && remainder !== null && (paise ?? 0) > remainder)
      return `At most ${money(remainder)} is left to give back.`;
    if (how === "share" && !percentOk)
      return "Enter a percentage from 0 to 100.";
    if (asksPurpose && !purpose) return "Say what this refund is for.";
    return null;
  };

  const body = (): Record<string, unknown> => {
    const saysFor = asksPurpose && purpose ? { purpose } : {};
    const session = presetOccurrenceId
      ? { occurrenceId: presetOccurrenceId }
      : {};
    if (how === "share")
      return { paymentId: id, tierOverridePct: percent, ...saysFor };
    // Everything left returns more than one top-up, so it names none.
    if (how === "full") return { paymentId: id, ...session };
    return {
      paymentId: id,
      amountPaise: paise,
      ...session,
      ...(presetTopUpRef ? { paysTopUp: presetTopUpRef } : {}),
      ...saysFor,
    };
  };

  const purposeField = asksPurpose && (
    <RefundPurposeField value={purpose} onChange={setPurpose} />
  );
  const options: ChoiceOption<HowMuch>[] = [
    {
      value: "full",
      title:
        remainder === null
          ? "Everything that is left"
          : `Everything left, ${money(remainder)}`,
      detail: p?.booking
        ? "Their booking ends."
        : "Nothing is left to give back after this.",
    },
    {
      value: "amount",
      title: "Another amount",
      detail: "What they booked stays, unless this is everything left.",
      extra: (
        <>
          <TextField
            id={`${fieldId}-amount`}
            label="Amount in rupees"
            inputMode="decimal"
            value={value}
            onChange={setValue}
            hint={
              remainder === null ? undefined : `At most ${money(remainder)}.`
            }
          />
          {purposeField}
        </>
      ),
    },
  ];
  const cancelsByRule =
    p?.appointment && PRICED_BY_CANCELLING.has(p.appointment.appointmentType);
  if (door === "override" || (cancelsByRule && !presetSession))
    options.push({
      value: "share",
      title: "A percentage you choose",
      detail:
        "The sum for cancelling now, with your percentage in place of the usual one. What is left always stays the most.",
      extra: (
        <>
          <TextField
            id={`${fieldId}-share`}
            label="Percentage, 0 to 100"
            inputMode="decimal"
            value={value}
            onChange={setValue}
          />
          {purposeField}
        </>
      ),
    });

  const pick = (next: HowMuch) => {
    // A rupee amount never becomes a percentage.
    if (how !== null && next !== "full" && next !== how) setValue("");
    setHow(next);
  };
  let confirmLabel = "Refund";
  if (how === "full" && remainder !== null)
    confirmLabel = `Refund ${money(remainder)}`;
  if (how === "amount" && paise) confirmLabel = `Refund ${money(paise)}`;
  if (how === "share" && percentOk) confirmLabel = `Refund at ${percent}%`;
  let gets: string | null = null;
  if (how === "full" && remainder !== null) gets = money(remainder);
  if (how === "amount" && paise) gets = money(paise);
  if (how === "share" && remainder !== null)
    gets = `Worked out when you confirm, at most ${money(remainder)}`;
  const buyer = p?.user.name ?? p?.user.email;
  const cost = p && bornBy(p, asksPurpose ? purpose : null);

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={buyer ? `Refund ${buyer}` : "Refund a payment"}
      description={
        p && remainder !== null
          ? paymentLine(p, remainder)
          : "Say which payment, then how much goes back."
      }
      confirmLabel={confirmLabel}
      tone="destructive"
      canConfirm={how !== null}
      requireReason={{}}
      requireTyped={typed}
      confirmFor={confirmFor}
      warning="Once it’s sent, a refund can’t be undone. Nobody else has to approve it."
      onConfirm={async ({ reason, typed: confirm }) => {
        const wrong = problem();
        if (wrong) throw new Error(wrong);
        await callDoor(
          "/api/admin/refunds/issue",
          {
            ...body(),
            idempotencyKey,
            reason,
            ...(confirm ? { confirm } : {}),
          },
          (data) => {
            const settled = settledOwedAnswer.safeParse(data);
            return settled.success
              ? `The refund is on its way. ${settled.data.result.settledOwed.note}`
              : "The refund is on its way";
          },
        );
      }}
    >
      {!presetPaymentId && (
        <PaymentNumberField
          value={typedPayment}
          onChange={setTypedPayment}
          problem={payment.isError ? "No payment has this number." : null}
        />
      )}
      {presetPaymentId && payment.isError && (
        <p role="alert" className="text-sm text-rose-700">
          This payment could not be looked up, so what is left on it is not
          known.
        </p>
      )}
      {p?.digitalProductPurchase && (
        <DownloadEvidence purchase={p.digitalProductPurchase} />
      )}
      <Choice<HowMuch>
        hideLegend
        legend="How much goes back"
        value={how}
        onChange={pick}
        options={options}
      />
      {p && how && (
        <Facts
          items={[
            [`${buyer ?? "The payer"} gets`, gets ?? "Enter how much"],
            [
              "It goes to",
              GOES_TO[
                REFUND_RETURNED_TO[
                  fundingRailForIntent((source ?? p).paymentIntent)
                ]
              ],
            ],
            beside !== "" && ["The learner’s own payment", beside],
            cost !== null && ["Who bears it", cost],
          ]}
        />
      )}
    </ConfirmDialog>
  );
}
