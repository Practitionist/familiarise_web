import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

export type OrgBillingReceiptKind =
  | "INVOICE_ISSUED"
  | "INVOICE_PAID"
  | "WALLET_TOPUP_CONFIRMED"
  | "INVOICE_DUE_AGAIN"
  | "WALLET_TOPUP_TAKEN_BACK"
  | "INVOICE_REFUNDED_TWICE"
  | "CREDIT_SENT_BACK";

interface SettledByCreditNote {
  total: string;
  received: string;
}

export interface OrgBillingReceiptEmailProps {
  kind: OrgBillingReceiptKind;
  recipientName: string;
  orgName: string;
  amountText: string;
  invoiceNumber?: string | null;
  dueDateText?: string | null;
  newBalanceText?: string | null;
  settledText?: string | null;
  owedText?: string | null;
  /** What credit of earlier invoices paid of this one; null when none did. */
  creditText?: string | null;
  /** The numbers of those earlier invoices. */
  creditFrom?: string;
  /** That credit paid all of it, so nothing is left to pay. */
  creditPaidAll?: boolean;
  /** Paid with no money and no earlier credit: its own credit came back from an invoice that was cancelled. */
  creditCameBack?: boolean;
  /** Credit notes took off the last of the invoice: its total, and the money that had come for it. */
  byCreditNote?: SettledByCreditNote | null;
  paysByTransfer?: boolean;
  /** Where the money of a refund made twice had already gone, after "had already". */
  refundedAfter?: string;
  bankReference?: string;
  dashboardUrl: string;
  unsubscribeUrl?: string | null;
}

function billingTitle(
  kind: OrgBillingReceiptKind,
  invLabel: string,
  orgName: string,
): string {
  if (kind === "INVOICE_ISSUED") {
    return `Invoice${invLabel} issued for ${orgName}`;
  }
  if (kind === "INVOICE_PAID") {
    return `Invoice${invLabel} paid for ${orgName}`;
  }
  if (kind === "INVOICE_DUE_AGAIN") {
    return `Invoice${invLabel} is due again`;
  }
  if (kind === "WALLET_TOPUP_TAKEN_BACK") {
    return "Your bank took back a wallet top-up";
  }
  if (kind === "INVOICE_REFUNDED_TWICE") {
    return `We refunded part of invoice${invLabel} twice`;
  }
  if (kind === "CREDIT_SENT_BACK") return "We sent your credit back";
  return `Wallet top-up confirmed for ${orgName}`;
}

const BILLING_CTA_LABELS: Record<OrgBillingReceiptKind, string> = {
  INVOICE_ISSUED: "View & pay invoice",
  INVOICE_PAID: "View receipt",
  WALLET_TOPUP_CONFIRMED: "View wallet balance",
  INVOICE_DUE_AGAIN: "Pay invoice",
  WALLET_TOPUP_TAKEN_BACK: "Add money",
  INVOICE_REFUNDED_TWICE: "View invoice",
  CREDIT_SENT_BACK: "Open your dashboard",
};

function OrgBillingBody(props: {
  kind: OrgBillingReceiptKind;
  invLabel: string;
  orgName: string;
  amountText: string;
  dueDateText?: string | null;
  newBalanceText?: string | null;
  settledText?: string | null;
  owedText?: string | null;
  creditText?: string | null;
  creditFrom?: string;
  creditPaidAll?: boolean;
  creditCameBack?: boolean;
  byCreditNote?: SettledByCreditNote | null;
  paysByTransfer?: boolean;
  refundedAfter?: string;
  bankReference?: string;
}) {
  const credit = `Credit from earlier invoices (${props.creditFrom})`;
  if (props.kind === "INVOICE_ISSUED") {
    return (
      <Text style={paragraph}>
        Invoice{props.invLabel ? <strong>{props.invLabel}</strong> : null} for{" "}
        <strong>{props.orgName}</strong> in the amount of{" "}
        <strong>{props.amountText}</strong> has been issued
        {props.dueDateText && !props.creditPaidAll ? (
          <>
            {" "}
            and is due on <strong>{props.dueDateText}</strong>
          </>
        ) : null}
        .
        {props.creditPaidAll
          ? ` ${credit} paid all of it, so there is nothing to pay.`
          : null}
        {props.creditText && !props.creditPaidAll ? (
          <>
            {" "}
            {credit} took <strong>{props.creditText}</strong> off it, so{" "}
            <strong>{props.owedText}</strong> is left to pay.
          </>
        ) : null}
      </Text>
    );
  }
  if (props.byCreditNote) {
    return (
      <Text style={paragraph}>
        Invoice
        {props.invLabel ? <strong>{props.invLabel}</strong> : null} of{" "}
        <strong>{props.byCreditNote.total}</strong> for{" "}
        <strong>{props.orgName}</strong> is settled by credit note, so nothing
        is left to pay. Money received for it:{" "}
        <strong>{props.byCreditNote.received}</strong>.
        {props.creditText ? ` ${credit}: ${props.creditText}.` : null}
      </Text>
    );
  }
  if (props.kind === "INVOICE_PAID" && props.creditPaidAll) {
    return (
      <Text style={paragraph}>
        {credit} paid all <strong>{props.amountText}</strong> of invoice
        {props.invLabel ? <strong>{props.invLabel}</strong> : null} on{" "}
        <strong>{props.orgName}</strong>, so there is nothing to pay.
      </Text>
    );
  }
  if (props.kind === "INVOICE_PAID" && props.creditCameBack) {
    return (
      <Text style={paragraph}>
        Nothing is left to pay for invoice
        {props.invLabel ? <strong>{props.invLabel}</strong> : null} on{" "}
        <strong>{props.orgName}</strong>. Credit it had given to another invoice
        came back to it when that invoice was cancelled.
      </Text>
    );
  }
  if (props.kind === "INVOICE_PAID") {
    return (
      <Text style={paragraph}>
        We received your payment of <strong>{props.amountText}</strong> for
        invoice{props.invLabel ? <strong>{props.invLabel}</strong> : null} on{" "}
        <strong>{props.orgName}</strong>.
        {props.creditText ? (
          <>
            {" "}
            {credit} paid the other <strong>{props.creditText}</strong>.
          </>
        ) : null}
      </Text>
    );
  }
  if (props.kind === "INVOICE_REFUNDED_TWICE") {
    return (
      <Text style={paragraph}>
        By mistake, we refunded <strong>{props.amountText}</strong> that{" "}
        <strong>{props.orgName}</strong> had paid for invoice
        {props.invLabel ? <strong>{props.invLabel}</strong> : null}, after that
        money had already {props.refundedAfter}.
        {props.owedText ? (
          <>
            {" "}
            So the invoice is due again, and <strong>
              {props.owedText}
            </strong>{" "}
            is left to pay.
          </>
        ) : (
          " Your organisation’s other credit covers it, so you owe nothing."
        )}
      </Text>
    );
  }
  if (props.kind === "CREDIT_SENT_BACK") {
    return (
      <Text style={paragraph}>
        We sent <strong>{props.orgName}</strong>{" "}
        <strong>{props.amountText}</strong> by bank transfer, reference{" "}
        <strong>{props.bankReference}</strong>. It is credit from its invoices
        that no next invoice will use.
      </Text>
    );
  }
  if (
    props.kind === "INVOICE_DUE_AGAIN" ||
    props.kind === "WALLET_TOPUP_TAKEN_BACK"
  ) {
    return (
      <Text style={paragraph}>
        Your bank took back <strong>{props.amountText}</strong> that{" "}
        <strong>{props.orgName}</strong> had paid us
        {props.kind === "INVOICE_DUE_AGAIN" ? (
          <>
            {" "}
            for invoice
            {props.invLabel ? <strong>{props.invLabel}</strong> : null}
          </>
        ) : (
          " as a wallet top-up"
        )}
        . Your organisation now owes <strong>{props.owedText}</strong>.
        {props.paysByTransfer
          ? " Pay it by bank transfer, and ask us where to send it."
          : null}{" "}
        New bookings on its account are paused until it’s paid. Sessions already
        booked still happen.
      </Text>
    );
  }
  return (
    <Text style={paragraph}>
      Your wallet top-up of <strong>{props.amountText}</strong> for{" "}
      <strong>{props.orgName}</strong> has been credited
      {props.settledText ? (
        <>
          . <strong>{props.settledText}</strong> of it settled an amount your
          organisation owed us
        </>
      ) : null}
      {props.newBalanceText ? (
        <>
          . Updated balance: <strong>{props.newBalanceText}</strong>
        </>
      ) : null}
      .
    </Text>
  );
}

export const OrgBillingReceiptEmail = ({
  kind,
  recipientName,
  orgName,
  amountText,
  invoiceNumber,
  dueDateText,
  newBalanceText,
  settledText,
  owedText,
  creditText,
  creditFrom,
  creditPaidAll = false,
  creditCameBack = false,
  byCreditNote = null,
  paysByTransfer = false,
  refundedAfter,
  bankReference,
  dashboardUrl,
  unsubscribeUrl,
}: OrgBillingReceiptEmailProps) => {
  const invLabel = invoiceNumber ? ` ${invoiceNumber}` : "";
  // Money refunded twice makes the invoice due again, unless other credit covered it.
  const shownAs =
    kind === "INVOICE_REFUNDED_TWICE" && owedText ? "INVOICE_DUE_AGAIN" : kind;
  const title = byCreditNote
    ? `Invoice${invLabel} settled by credit note for ${orgName}`
    : billingTitle(shownAs, invLabel, orgName);
  let ctaLabel = BILLING_CTA_LABELS[shownAs];
  if (paysByTransfer) ctaLabel = "See what you owe";
  else if (byCreditNote || (kind === "INVOICE_ISSUED" && creditPaidAll)) {
    ctaLabel = "View invoice";
  }

  return (
    <EmailLayout preview={title} unsubscribeUrl={unsubscribeUrl} showSupport>
      <Text style={heading}>{title}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      <OrgBillingBody
        kind={kind}
        invLabel={invLabel}
        orgName={orgName}
        amountText={amountText}
        dueDateText={dueDateText}
        newBalanceText={newBalanceText}
        settledText={settledText}
        owedText={owedText}
        creditText={creditText}
        creditFrom={creditFrom}
        creditPaidAll={creditPaidAll}
        creditCameBack={creditCameBack}
        byCreditNote={byCreditNote}
        paysByTransfer={paysByTransfer}
        refundedAfter={refundedAfter}
        bankReference={bankReference}
      />
      <Section style={buttonContainer}>
        <Button style={button} href={dashboardUrl}>
          {ctaLabel}
        </Button>
      </Section>
    </EmailLayout>
  );
};

export default OrgBillingReceiptEmail;
