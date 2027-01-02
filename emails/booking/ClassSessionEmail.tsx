import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

export type ClassSessionEmailKind =
  | "CANCELLED"
  | "MAKEUP_SCHEDULED"
  | "SESSION_REFUNDED"
  | "EXIT_AVAILABLE"
  | "MISSED_RECORDING"
  | "COMPLETED";

export interface ClassSessionEmailProps {
  kind: ClassSessionEmailKind;
  recipientName?: string;
  planTitle: string;
  expertName?: string;
  appointmentType?: string;
  startsAtText?: string;
  makeUpByText?: string;
  amountText?: string;
  missedCount?: number;
  voided?: boolean;
  /** COMPLETED by its host before the last session: how many ran and what comes back. */
  endedEarlyText?: string;
  recordingUrl?: string | null;
  dashboardUrl: string;
  unsubscribeUrl?: string | null;
}

export function classSessionSubject(
  args: Pick<
    ClassSessionEmailProps,
    "kind" | "planTitle" | "voided" | "appointmentType" | "endedEarlyText"
  >,
): string {
  switch (args.kind) {
    case "CANCELLED":
      return args.voided
        ? `Session did not count: ${args.planTitle}`
        : `Session cancelled: ${args.planTitle}`;
    case "MAKEUP_SCHEDULED":
      return `Make-up session scheduled: ${args.planTitle}`;
    case "SESSION_REFUNDED":
      return `Session refund processed: ${args.planTitle}`;
    case "EXIT_AVAILABLE":
      return `Full exit refund option available: ${args.planTitle}`;
    case "MISSED_RECORDING":
      return `You missed your session: ${args.planTitle}`;
    case "COMPLETED":
      return args.endedEarlyText
        ? `Your class ended early: ${args.planTitle}`
        : `Session completed: ${args.planTitle}`;
  }
}

const ACTION_LABEL_BY_KIND: Record<ClassSessionEmailKind, string> = {
  CANCELLED: "Open dashboard",
  MAKEUP_SCHEDULED: "Open dashboard",
  SESSION_REFUNDED: "Open dashboard",
  EXIT_AVAILABLE: "Open dashboard",
  MISSED_RECORDING: "Open your booking",
  COMPLETED: "Open your booking",
};

function resolveClassSessionActionHref(
  kind: ClassSessionEmailKind,
  dashboardUrl: string,
  recordingUrl?: string | null,
): string {
  if (kind === "MISSED_RECORDING" && recordingUrl) return recordingUrl;
  return dashboardUrl;
}

function renderClassSessionBody(args: {
  kind: ClassSessionEmailKind;
  planTitle: string;
  expertName?: string;
  appointmentType: string;
  startsAtText?: string;
  makeUpByText?: string;
  amountText?: string;
  missedCount: number;
  voided: boolean;
  endedEarlyText?: string;
}): React.ReactNode {
  const {
    kind,
    planTitle,
    expertName,
    appointmentType,
    startsAtText,
    makeUpByText,
    amountText,
    missedCount,
    voided,
  } = args;
  const sessionPrefix = startsAtText ? `${startsAtText} ` : "";

  switch (kind) {
    case "CANCELLED":
      return (
        <Text style={paragraph}>
          {voided ? (
            <>
              Your {sessionPrefix}session of <strong>{planTitle}</strong> did
              not run long enough to count as held.
            </>
          ) : (
            <>
              Your {sessionPrefix}session of <strong>{planTitle}</strong> was
              cancelled.
            </>
          )}{" "}
          {expertName ?? "Your host"} has
          {makeUpByText ? ` until ${makeUpByText}` : " 14 days"} to schedule a
          make-up session, or that session is refunded automatically.
        </Text>
      );
    case "MAKEUP_SCHEDULED":
      return (
        <Text style={paragraph}>
          A make-up session for <strong>{planTitle}</strong> has been scheduled
          {startsAtText ? (
            <>
              {" "}
              on <strong>{startsAtText}</strong>
            </>
          ) : null}
          .
        </Text>
      );
    case "SESSION_REFUNDED":
      return (
        <Text style={paragraph}>
          A missed session of <strong>{planTitle}</strong> was not made up in
          time
          {amountText ? (
            <>
              , so <strong>{amountText}</strong> is on its way back to you
            </>
          ) : null}
          .
        </Text>
      );
    case "EXIT_AVAILABLE":
      return (
        <Text style={paragraph}>
          <strong>{planTitle}</strong> has had {missedCount} missed session
          {missedCount === 1 ? "" : "s"}. You may exit the remaining series from
          your dashboard for a full refund of upcoming sessions.
        </Text>
      );
    case "MISSED_RECORDING":
      return (
        <Text style={paragraph}>
          The {sessionPrefix}session of <strong>{planTitle}</strong> was held
          and you were marked absent. Its recording, when there is one, appears
          on your booking.
        </Text>
      );
    case "COMPLETED":
      return args.endedEarlyText ? (
        <Text style={paragraph}>
          Your host ended <strong>{planTitle}</strong> early.{" "}
          {args.endedEarlyText} It stays on your bookings with its recordings.
        </Text>
      ) : (
        <Text style={paragraph}>
          Your {appointmentType} for <strong>{planTitle}</strong> has ended. Its
          recording and shared materials, when there are any, stay on your
          booking.
        </Text>
      );
  }
}

export function ClassSessionEmail({
  kind,
  recipientName = "there",
  planTitle,
  expertName,
  appointmentType = "session",
  startsAtText,
  makeUpByText,
  amountText,
  missedCount = 1,
  voided = false,
  endedEarlyText,
  recordingUrl,
  dashboardUrl,
  unsubscribeUrl,
}: Readonly<ClassSessionEmailProps>) {
  const subject = classSessionSubject({
    kind,
    planTitle,
    voided,
    appointmentType,
    endedEarlyText,
  });

  const actionHref = resolveClassSessionActionHref(
    kind,
    dashboardUrl,
    recordingUrl,
  );
  const actionLabel = endedEarlyText
    ? "Open your class"
    : ACTION_LABEL_BY_KIND[kind];

  return (
    <EmailLayout preview={subject} unsubscribeUrl={unsubscribeUrl}>
      <Text style={heading}>{subject}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>

      {renderClassSessionBody({
        kind,
        planTitle,
        expertName,
        appointmentType,
        startsAtText,
        makeUpByText,
        amountText,
        missedCount,
        voided,
        endedEarlyText,
      })}

      <Section style={buttonContainer}>
        <Button style={button} href={actionHref}>
          {actionLabel}
        </Button>
      </Section>
    </EmailLayout>
  );
}

export default ClassSessionEmail;
