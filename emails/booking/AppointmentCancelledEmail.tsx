import * as React from "react";
import { Button, Link, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  link,
  paragraph,
} from "@/emails/components/styles";

export interface AppointmentCancelledEmailProps {
  recipientName: string;
  /** Pre-formatted in the recipient's zone; absent when the booking held no time yet. */
  startsAtText?: string;
  /** Who cancelled, as a name or a role ("The expert", "Familiarise"). */
  cancelledBy: string;
  reason?: string;
  /** For the payer only, e.g. "A refund of ₹1,200 is on its way". */
  refundText?: string;
  /** A host removed this one seat; the event itself goes ahead. */
  removedFrom?: { eventLabel: string; planTitle: string };
  /** The request was declined before it was ever confirmed. */
  declined?: boolean;
  /** A whole mentorship or class ended; the sessions are those still to come. */
  plan?: {
    kind: "mentorship" | "class";
    title: string;
    sessionTexts: readonly string[];
    moreSessions?: number;
  };
  /** Learners only: the signed .ics that takes the entry they already have out of their calendar. */
  calendarUrl?: string | null;
  dashboardUrl: string;
  unsubscribeUrl?: string | null;
}

function CancelledPlan({
  plan,
  cancelledBy,
}: Readonly<{
  plan: NonNullable<AppointmentCancelledEmailProps["plan"]>;
  cancelledBy: string;
}>) {
  return (
    <>
      <Text style={paragraph}>
        {cancelledBy} cancelled the {plan.kind} <strong>{plan.title}</strong>.
      </Text>
      {plan.sessionTexts.length > 0 && (
        <Text style={paragraph}>
          These sessions will not take place:
          {plan.sessionTexts.map((when) => (
            <React.Fragment key={when}>
              <br />
              {when}
            </React.Fragment>
          ))}
          {plan.moreSessions ? (
            <>
              <br />
              and {plan.moreSessions} more
            </>
          ) : null}
        </Text>
      )}
    </>
  );
}

function RemoveFromCalendar({ url }: Readonly<{ url?: string | null }>) {
  if (!url) return null;
  return (
    <Text style={paragraph}>
      Is it in your calendar?{" "}
      <Link href={url} style={link}>
        Open this calendar file (.ics)
      </Link>{" "}
      to take it out. If you added it with our Google Calendar link, delete that
      entry yourself.
    </Text>
  );
}

export default function AppointmentCancelledEmail({
  recipientName,
  startsAtText,
  cancelledBy,
  reason,
  refundText,
  removedFrom,
  declined,
  plan,
  calendarUrl,
  dashboardUrl,
  unsubscribeUrl,
}: AppointmentCancelledEmailProps) {
  if (removedFrom) {
    const removedTitle = `You were removed from ${removedFrom.planTitle}`;
    return (
      <EmailLayout preview={removedTitle} unsubscribeUrl={unsubscribeUrl}>
        <Text style={heading}>{removedTitle}</Text>
        <Text style={paragraph}>Hi {recipientName},</Text>
        <Text style={paragraph}>
          {cancelledBy} removed you from the {removedFrom.eventLabel}{" "}
          <strong>{removedFrom.planTitle}</strong>, so you no longer have a seat
          in it.
        </Text>
        {reason && (
          <Text style={paragraph}>
            Reason given: <em>{reason}</em>
          </Text>
        )}
        {refundText && <Text style={paragraph}>{refundText}</Text>}
        <RemoveFromCalendar url={calendarUrl} />
        <Section style={buttonContainer}>
          <Button style={button} href={dashboardUrl}>
            View details
          </Button>
        </Section>
      </EmailLayout>
    );
  }
  if (declined) {
    const declinedTitle = "Your booking request was declined";
    return (
      <EmailLayout preview={declinedTitle} unsubscribeUrl={unsubscribeUrl}>
        <Text style={heading}>{declinedTitle}</Text>
        <Text style={paragraph}>Hi {recipientName},</Text>
        <Text style={paragraph}>
          {cancelledBy} declined your request
          {startsAtText ? (
            <>
              {" "}
              for the session on <strong>{startsAtText}</strong>.
            </>
          ) : (
            "."
          )}
        </Text>
        {refundText && <Text style={paragraph}>{refundText}</Text>}
        <Text style={paragraph}>
          You can book another time from your dashboard whenever you are ready.
        </Text>
        <Section style={buttonContainer}>
          <Button style={button} href={dashboardUrl}>
            View details
          </Button>
        </Section>
      </EmailLayout>
    );
  }
  let title = "Your session was cancelled";
  if (plan) title = `Your ${plan.kind} ${plan.title} was cancelled`;
  else if (startsAtText) {
    title = `Your session on ${startsAtText} was cancelled`;
  }
  return (
    <EmailLayout preview={title} unsubscribeUrl={unsubscribeUrl}>
      <Text style={heading}>{title}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      {plan ? (
        <CancelledPlan plan={plan} cancelledBy={cancelledBy} />
      ) : (
        <Text style={paragraph}>
          {cancelledBy} cancelled
          {startsAtText ? (
            <>
              {" "}
              the session scheduled for <strong>{startsAtText}</strong>.
            </>
          ) : (
            " this session."
          )}
        </Text>
      )}
      {reason && (
        <Text style={paragraph}>
          Reason given: <em>{reason}</em>
        </Text>
      )}
      {refundText && <Text style={paragraph}>{refundText}</Text>}
      <RemoveFromCalendar url={calendarUrl} />
      <Text style={paragraph}>
        You can book another time from your dashboard whenever you are ready.
      </Text>
      <Section style={buttonContainer}>
        <Button style={button} href={dashboardUrl}>
          View details
        </Button>
      </Section>
    </EmailLayout>
  );
}
