import Link from "next/link";
import type { ReactNode } from "react";

import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { Panel } from "@/components/dashboard/Panel";
import { KeyValueList } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { useCaseLink } from "@/hooks/usePaymentView";
import { REFUND_PURPOSE_COPY } from "@/lib/booking/refund-purpose-choice";
import { paymentLegLabel } from "@/lib/labels/money-labels";
import {
  earningStatusBadge,
  payoutStatusBadge,
  refundStatusBadge,
} from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";
import type {
  PaymentCreditNote,
  PaymentDetail,
  PaymentDetailEarning,
  PaymentDetailRefund,
} from "@/types/payments";

const LINK =
  "font-medium text-foreground underline underline-offset-4 hover:text-muted-foreground";

export interface MoneyTrailLinks {
  basePath: string;
  canOpenUsers: boolean;
  /** The Earnings list opens for a viewer who manages payouts. */
  canOpenEarnings: boolean;
  canOpenPayouts: boolean;
  canOpenRefunds: boolean;
}

function EarningLine({
  earning,
  currency,
  links,
}: Readonly<{
  earning: PaymentDetailEarning;
  currency: string;
  links: MoneyTrailLinks;
}>) {
  const keepCase = useCaseLink();
  const name = earning.expert.name ?? earning.expert.email;
  const amount = formatCurrencyAmount(earning.expertSharePaise, currency);
  return (
    <li className="space-y-1">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {links.canOpenEarnings ? (
          <Link
            href={keepCase(
              `${links.basePath}/money/payouts?tab=earnings&expertProfileId=${encodeURIComponent(earning.expertProfileId)}`,
            )}
            className={LINK}
          >
            {amount}
          </Link>
        ) : (
          <span className="font-medium tabular-nums">{amount}</span>
        )}
        <span>to</span>
        {links.canOpenUsers ? (
          <Link
            href={keepCase(
              `${links.basePath}/users/${encodeURIComponent(earning.expert.id)}`,
            )}
            className={LINK}
          >
            {name}
          </Link>
        ) : (
          <span>{name}</span>
        )}
        <StatusBadge {...earningStatusBadge(earning.status)} />
      </p>
      <p className="text-xs text-muted-foreground">
        Platform fee {formatCurrencyAmount(earning.platformFeePaise, currency)}
      </p>
      {earning.payout && (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {links.canOpenPayouts ? (
            <Link
              href={keepCase(
                `${links.basePath}/money/payouts?status=all&q=${encodeURIComponent(earning.payout.id)}`,
              )}
              className={LINK}
            >
              Payout
            </Link>
          ) : (
            <span>Payout</span>
          )}
          <CopyId value={earning.payout.id} label="payout id" />
          <StatusBadge {...payoutStatusBadge(earning.payout.status)} />
        </p>
      )}
    </li>
  );
}

function RefundLine({
  refund,
  links,
}: Readonly<{ refund: PaymentDetailRefund; links: MoneyTrailLinks }>) {
  const amount = formatCurrencyAmount(refund.amountPaise, refund.currency);
  return (
    <li className="space-y-1">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {links.canOpenRefunds && refund.refundId ? (
          <Link
            href={`${links.basePath}/money/refunds?tab=all&q=${encodeURIComponent(refund.refundId)}`}
            className={LINK}
          >
            {amount}
          </Link>
        ) : (
          <span className="font-medium tabular-nums">{amount}</span>
        )}
        <StatusBadge {...refundStatusBadge(refund.status)} />
        <OperatorTime
          value={refund.createdAt}
          className="text-xs text-muted-foreground"
        />
      </p>
      {refund.purpose && (
        <p className="text-xs">{REFUND_PURPOSE_COPY[refund.purpose].label}</p>
      )}
      {refund.reason && (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {refund.reason}
        </p>
      )}
    </li>
  );
}

function CreditNoteLine({
  note,
  paymentId,
  currency,
}: Readonly<{ note: PaymentCreditNote; paymentId: string; currency: string }>) {
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <a
        href={`/api/payments/${paymentId}/credit-note/${note.id}/pdf`}
        className={LINK}
      >
        {note.creditNoteNumber}
      </a>
      <span className="tabular-nums">
        {formatCurrencyAmount(note.totalPaise, currency)}
      </span>
      <OperatorTime
        value={note.issuedAt}
        kind="date"
        className="text-xs text-muted-foreground"
      />
    </li>
  );
}

const lines = (children: ReactNode) => (
  <ul className="space-y-3">{children}</ul>
);

/**
 * The stored rows behind a payment, one line each; a line with no row is left
 * out. A payment that was never captured charged nothing, so it has no Charged
 * or Paid with line.
 */
function trailItems(
  payment: PaymentDetail,
  links: MoneyTrailLinks,
  captured: boolean,
) {
  const money = (paise: number) =>
    formatCurrencyAmount(paise, payment.currency);
  const earnings = payment.earnings ?? [];
  const creditNotes = payment.consumerInvoice?.creditNotes ?? [];
  const items: { label: string; value: ReactNode }[] = [
    { label: "Price", value: money(payment.originalAmountPaise) },
  ];
  if (payment.taxAmountPaise > 0) {
    items.push({ label: "GST", value: money(payment.taxAmountPaise) });
  }
  if (captured) {
    items.push({ label: "Charged", value: money(payment.amountPaise) });
  }
  if (captured && payment.legs.length > 0) {
    items.push({
      label: "Paid with",
      value: lines(
        payment.legs.map((leg) => (
          <li key={leg.source}>
            {paymentLegLabel(leg.source)}{" "}
            <span className="tabular-nums">{money(leg.amountPaise)}</span>
          </li>
        )),
      ),
    });
  }
  if (earnings.length > 0) {
    items.push({
      label: "Expert earning",
      value: lines(
        earnings.map((earning) => (
          <EarningLine
            key={earning.id}
            earning={earning}
            currency={payment.currency}
            links={links}
          />
        )),
      ),
    });
  }
  if (payment.consumerInvoice) {
    items.push({
      label: "Invoice",
      value: (
        <a href={`/api/payments/${payment.id}/invoice/pdf`} className={LINK}>
          {payment.consumerInvoice.invoiceNumber}
        </a>
      ),
    });
  }
  if (payment.refunds.length > 0) {
    items.push({
      label: "Refunds",
      value: lines(
        payment.refunds.map((refund) => (
          <RefundLine key={refund.id} refund={refund} links={links} />
        )),
      ),
    });
  }
  if (creditNotes.length > 0) {
    items.push({
      label: "Credit notes",
      value: lines(
        creditNotes.map((note) => (
          <CreditNoteLine
            key={note.id}
            note={note}
            paymentId={payment.id}
            currency={payment.currency}
          />
        )),
      ),
    });
  }
  return items;
}

/** Where a payment's money went, read from the rows it left behind; for a payment never captured, what was asked. */
export function MoneyTrail({
  payment,
  links,
  captured,
}: Readonly<{
  payment: PaymentDetail;
  links: MoneyTrailLinks;
  /** Whether the gateway took the money: the page's one reading of the status. */
  captured: boolean;
}>) {
  return (
    <Panel title="Where the money went" padded>
      {!captured && (
        <p className="mb-3 text-sm text-muted-foreground">
          No money moved: this payment was not completed.
        </p>
      )}
      <KeyValueList items={trailItems(payment, links, captured)} />
    </Panel>
  );
}
