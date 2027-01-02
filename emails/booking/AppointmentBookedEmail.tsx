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

export interface AppointmentBookedEmailProps {
  role: "learner" | "expert";
  recipientName: string;
  otherPartyName: string;
  planTitle: string;
  appointmentType: string;
  /** Pre-formatted in the recipient's zone, zone label included; null only when `subscribed`. */
  startsAtText: string | null;
  /** A mentorship bought before any session, told to its expert. */
  subscribed?: boolean;
  /** How many of the plan's first sessions fit, and what happens at 48 hours; only when some do not. */
  shortfallText?: string;
  /** The organisation that paid for the learner's booking. */
  paidBy?: string;
  dashboardUrl: string;
  cancellationWindowText?: string;
  /** The attendee's own add-to-calendar links; absent for the host. */
  calendar?: { googleUrl: string; icsUrl: string } | null;
  unsubscribeUrl?: string | null;
}

// One payload reaches both parties, so the copy switches on `role`: the
// learner hears "confirmed", the expert "new booking" or "new mentorship".
export default function AppointmentBookedEmail({
  role,
  recipientName,
  otherPartyName,
  planTitle,
  appointmentType,
  startsAtText,
  subscribed,
  shortfallText,
  paidBy,
  dashboardUrl,
  cancellationWindowText,
  calendar,
  unsubscribeUrl,
}: AppointmentBookedEmailProps) {
  if (subscribed || !startsAtText) {
    return (
      <EmailLayout
        preview={`${planTitle} — new mentorship`}
        unsubscribeUrl={unsubscribeUrl}
      >
        <Text
          style={heading}
        >{`New mentorship: ${otherPartyName} for ${planTitle}`}</Text>
        <Text style={paragraph}>Hi {recipientName},</Text>
        <Text style={paragraph}>
          {otherPartyName} booked your mentorship <strong>{planTitle}</strong> —
          schedule their sessions.
        </Text>
        {shortfallText ? <Text style={paragraph}>{shortfallText}</Text> : null}
        <Text style={paragraph}>
          The sessions appear on your dashboard and theirs once you schedule
          them.
        </Text>
        <Section style={buttonContainer}>
          <Button style={button} href={dashboardUrl}>
            Schedule sessions
          </Button>
        </Section>
      </EmailLayout>
    );
  }
  const title =
    role === "learner"
      ? `Your ${appointmentType} with ${otherPartyName} is confirmed`
      : `New booking: ${otherPartyName} for ${planTitle}`;
  return (
    <EmailLayout
      preview={`${planTitle} — ${startsAtText}`}
      unsubscribeUrl={unsubscribeUrl}
    >
      <Text style={heading}>{title}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      <Text style={paragraph}>
        {role === "learner" ? (
          <>
            Your {appointmentType} for <strong>{planTitle}</strong> with{" "}
            {otherPartyName} is booked for <strong>{startsAtText}</strong>.
          </>
        ) : (
          <>
            {otherPartyName} booked your {appointmentType}{" "}
            <strong>{planTitle}</strong> for <strong>{startsAtText}</strong>.
          </>
        )}
      </Text>
      {paidBy ? (
        <Text style={paragraph}>
          Booked by {paidBy} — nothing for you to pay.
        </Text>
      ) : null}
      <Text style={paragraph}>
        A meeting room is created for this session and the join link appears on
        your dashboard on the day.
      </Text>
      <Text style={paragraph}>
        {cancellationWindowText
          ? `Need to change plans? You can reschedule or cancel from your dashboard ${cancellationWindowText}.`
          : "Need to change plans? You can reschedule or cancel from your dashboard; the plan's cancellation policy applies."}
      </Text>
      {calendar ? (
        <Text style={paragraph}>
          Add it to your calendar:{" "}
          <Link href={calendar.googleUrl} style={link}>
            Google Calendar
          </Link>{" "}
          or{" "}
          <Link href={calendar.icsUrl} style={link}>
            Apple, Outlook and others (.ics)
          </Link>
          .
        </Text>
      ) : null}
      <Section style={buttonContainer}>
        <Button style={button} href={dashboardUrl}>
          View booking
        </Button>
      </Section>
    </EmailLayout>
  );
}
