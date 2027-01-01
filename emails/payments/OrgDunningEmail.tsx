import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

export type OrgOperationalEmailKind =
  | "INVOICE_OVERDUE"
  | "MEMBER_OVERAGE_TIMED_OUT"
  | "LICENSE_RENEWAL_UPCOMING"
  | "PROGRAM_CAP_NEAR"
  | "PROGRAM_EXHAUSTED"
  | "DATA_EXPORT_READY";

export interface OrgDunningEmailProps {
  kind: OrgOperationalEmailKind;
  recipientName?: string;
  orgName: string;
  invoiceNumber?: string;
  daysLate?: number;
  reminderStage?: number;
  dueDateText?: string;
  programName?: string;
  assigneeName?: string;
  amountText?: string;
  expectedTotalText?: string;
  renewalDateText?: string;
  expiresAtText?: string;
  daysUntilRenewal?: number;
  cycle?: string;
  engagementsUsed?: number;
  cap?: number;
  usedPct?: number;
  /** What a refused member had used of their limit, and the day the period ends. */
  used?: string;
  periodEnd?: string;
  /** Their expert set a session of a mentorship they already have, and it was refused. */
  mentorship?: boolean;
  actionUrl: string;
  unsubscribeUrl?: string | null;
}

export function orgOperationalEmailSubject(
  args: Pick<
    OrgDunningEmailProps,
    | "kind"
    | "orgName"
    | "programName"
    | "daysUntilRenewal"
    | "invoiceNumber"
    | "daysLate"
    | "reminderStage"
    | "mentorship"
  >,
): string {
  if (args.reminderStage && args.reminderStage > 3 && args.invoiceNumber) {
    return `Sponsored bookings paused: Invoice ${args.invoiceNumber} overdue`;
  }
  switch (args.kind) {
    case "INVOICE_OVERDUE": {
      const inv = args.invoiceNumber ?? "your invoice";
      if (typeof args.daysLate === "number") {
        const dayUnit = args.daysLate === 1 ? "day" : "days";
        return `Invoice ${inv} is ${args.daysLate} ${dayUnit} overdue`;
      }
      return `Invoice ${inv} is overdue`;
    }
    case "MEMBER_OVERAGE_TIMED_OUT":
      return `Payment window closed for ${args.programName ?? "programme"} at ${args.orgName}`;
    case "LICENSE_RENEWAL_UPCOMING": {
      if (typeof args.daysUntilRenewal !== "number") {
        return `Upcoming licence renewal for ${args.orgName}`;
      }
      const dayUnit = args.daysUntilRenewal === 1 ? "day" : "days";
      return `Licence renewal in ${args.daysUntilRenewal} ${dayUnit} for ${args.orgName}`;
    }
    case "PROGRAM_CAP_NEAR":
      return `Programme allowance nearly used up: ${args.programName ?? args.orgName}`;
    case "PROGRAM_EXHAUSTED":
      return `${args.mentorship ? "A mentorship needs more than your limit" : "A member’s booking was refused"}: ${args.programName ?? args.orgName}`;
    case "DATA_EXPORT_READY":
      return `Your data export for ${args.orgName} is ready`;
  }
}

const DUNNING_BUTTON_LABEL: Record<OrgOperationalEmailKind, string> = {
  INVOICE_OVERDUE: "Pay now",
  MEMBER_OVERAGE_TIMED_OUT: "Open billing",
  LICENSE_RENEWAL_UPCOMING: "Open workspace",
  PROGRAM_CAP_NEAR: "Open workspace",
  PROGRAM_EXHAUSTED: "Open the programme",
  DATA_EXPORT_READY: "Download export",
};

function renderOrgDunningBody(args: {
  kind: OrgOperationalEmailKind;
  orgName: string;
  invoiceNumber?: string;
  daysLate?: number;
  reminderStage?: number;
  dueDateText?: string;
  programName?: string;
  assigneeName?: string;
  amountText?: string;
  expectedTotalText?: string;
  renewalDateText?: string;
  expiresAtText?: string;
  cycle?: string;
  engagementsUsed?: number;
  cap?: number;
  usedPct?: number;
  used?: string;
  periodEnd?: string;
  mentorship?: boolean;
}): React.ReactNode {
  const {
    kind,
    orgName,
    invoiceNumber,
    reminderStage,
    dueDateText,
    programName,
    assigneeName,
    amountText,
    expectedTotalText,
    renewalDateText,
    expiresAtText,
    cycle,
    engagementsUsed,
    cap,
    usedPct,
    used,
    periodEnd,
    mentorship,
  } = args;

  if (reminderStage && reminderStage > 3) {
    return (
      <Text style={paragraph}>
        {invoiceNumber ? (
          <>
            Invoice <strong>{invoiceNumber}</strong> for{" "}
            <strong>{orgName}</strong>
            {amountText ? <> ({amountText})</> : null} is past due, and
            sponsored bookings have been paused until the overdue invoice is
            settled.
          </>
        ) : (
          <>
            Sponsored bookings for <strong>{orgName}</strong> have been paused
            until the overdue invoice is settled.
          </>
        )}
      </Text>
    );
  }

  switch (kind) {
    case "INVOICE_OVERDUE":
      return (
        <>
          <Text style={paragraph}>
            Invoice <strong>{invoiceNumber ?? "your invoice"}</strong> for{" "}
            <strong>{orgName}</strong>
            {amountText ? (
              <>
                , totalling <strong>{amountText}</strong>,
              </>
            ) : null}
            {dueDateText ? ` was due on ${dueDateText} and` : ""} is still
            unpaid.
          </Text>
          {reminderStage && reminderStage > 0 ? (
            <Text style={paragraph}>This is reminder {reminderStage}.</Text>
          ) : null}
        </>
      );
    case "MEMBER_OVERAGE_TIMED_OUT":
      return (
        <Text style={paragraph}>
          The payment window for your{" "}
          <strong>{programName ?? "programme"}</strong> overage
          {amountText ? (
            <>
              {" "}
              of <strong>{amountText}</strong>
            </>
          ) : null}{" "}
          at <strong>{orgName}</strong> has closed. Contact your programme
          administrator if you still need to schedule this session.
        </Text>
      );
    case "LICENSE_RENEWAL_UPCOMING":
      return (
        <Text style={paragraph}>
          <strong>{orgName}</strong>&apos;s{" "}
          {cycle ? `${cycle.toLowerCase()} ` : ""}enterprise licence renews
          {renewalDateText ? (
            <>
              {" "}
              on <strong>{renewalDateText}</strong>
            </>
          ) : null}
          {expectedTotalText ? (
            <>
              {" "}
              for an estimated <strong>{expectedTotalText}</strong>
            </>
          ) : null}
          . Review your active seats and billing method ahead of renewal.
        </Text>
      );
    case "PROGRAM_CAP_NEAR":
      return (
        <Text style={paragraph}>
          <strong>{assigneeName ?? "A member"}</strong> has used{" "}
          <strong>
            {engagementsUsed ?? 0} of {cap ?? 0}
          </strong>{" "}
          engagements
          {typeof usedPct === "number" ? ` (${usedPct}%)` : ""} in{" "}
          <strong>{programName ?? "your programme"}</strong> at{" "}
          <strong>{orgName}</strong>.
        </Text>
      );
    case "PROGRAM_EXHAUSTED":
      if (mentorship) {
        return (
          <>
            <Text style={paragraph}>
              <strong>{assigneeName ?? "A member"}</strong>’s mentorship needs
              more sessions than your limit allows under{" "}
              <strong>{programName ?? "your programme"}</strong> at{" "}
              <strong>{orgName}</strong>. They have used <strong>{used}</strong>
              , so the next session could not be set.
            </Text>
            <Text style={paragraph}>
              Raise the programme’s limit to continue. This is the only notice
              for the period that ends on {periodEnd}, even if other bookings
              are refused. A member whose period has other dates has a notice of
              their own.
            </Text>
          </>
        );
      }
      return (
        <>
          <Text style={paragraph}>
            <strong>{assigneeName ?? "A member"}</strong> could not book under{" "}
            <strong>{programName ?? "your programme"}</strong> at{" "}
            <strong>{orgName}</strong>. They have used <strong>{used}</strong>,
            and too little is left for this booking.
          </Text>
          <Text style={paragraph}>
            To let them book, raise the programme’s limit. Until then they can
            pay for sessions themselves. This is the only notice for the period
            that ends on {periodEnd}, even if other bookings are refused. A
            member whose period has other dates has a notice of their own.
          </Text>
        </>
      );
    case "DATA_EXPORT_READY":
      return (
        <Text style={paragraph}>
          Your requested data export for <strong>{orgName}</strong> is ready to
          download
          {expiresAtText ? (
            <>
              . The download link expires on <strong>{expiresAtText}</strong>
            </>
          ) : null}
          .
        </Text>
      );
  }
}

export function OrgDunningEmail({
  kind,
  recipientName = "there",
  orgName,
  invoiceNumber,
  daysLate,
  reminderStage,
  dueDateText,
  programName,
  assigneeName,
  amountText,
  expectedTotalText,
  renewalDateText,
  expiresAtText,
  daysUntilRenewal,
  cycle,
  engagementsUsed,
  cap,
  usedPct,
  used,
  periodEnd,
  mentorship,
  actionUrl,
  unsubscribeUrl,
}: Readonly<OrgDunningEmailProps>) {
  const subject = orgOperationalEmailSubject({
    kind,
    orgName,
    programName,
    daysUntilRenewal,
    invoiceNumber,
    daysLate,
    reminderStage,
    mentorship,
  });

  const buttonLabel = DUNNING_BUTTON_LABEL[kind];

  return (
    <EmailLayout preview={subject} unsubscribeUrl={unsubscribeUrl} showSupport>
      <Text style={heading}>{subject}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>

      {renderOrgDunningBody({
        kind,
        orgName,
        invoiceNumber,
        daysLate,
        reminderStage,
        dueDateText,
        programName,
        assigneeName,
        amountText,
        expectedTotalText,
        renewalDateText,
        expiresAtText,
        cycle,
        engagementsUsed,
        cap,
        usedPct,
        used,
        periodEnd,
        mentorship,
      })}

      <Section style={buttonContainer}>
        <Button style={button} href={actionUrl}>
          {buttonLabel}
        </Button>
      </Section>
    </EmailLayout>
  );
}

export default OrgDunningEmail;
