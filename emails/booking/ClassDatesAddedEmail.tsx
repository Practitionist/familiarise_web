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

export interface ClassDatesAddedEmailProps {
  recipientName: string;
  planTitle: string;
  /** Every new date; `clash` marks one the learner already has a booking on, `outsideDays` one the class had not promised. */
  dates: { text: string; clash: boolean; outsideDays?: boolean }[];
  giveBackByText?: string;
  calendarUrl?: string | null;
  dashboardUrl: string;
  unsubscribeUrl?: string | null;
}

/** A learner's notice that the host dated more sessions of the class they bought. */
export default function ClassDatesAddedEmail({
  recipientName,
  planTitle,
  dates,
  giveBackByText,
  calendarUrl,
  dashboardUrl,
  unsubscribeUrl,
}: ClassDatesAddedEmailProps) {
  const title = `New dates for ${planTitle}`;
  return (
    <EmailLayout preview={title} unsubscribeUrl={unsubscribeUrl}>
      <Text style={heading}>{title}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      <Text style={paragraph}>
        Your host set dates for {dates.length === 1 ? "a session" : "sessions"}{" "}
        you already paid for:
      </Text>
      {dates.map((date) => (
        <Text key={date.text} style={paragraph}>
          {date.text}
          {date.clash ? " (you already have a booking then)" : ""}
          {date.outsideDays ? " (not one of the class's usual days)" : ""}
        </Text>
      ))}
      {giveBackByText ? (
        <Text style={paragraph}>
          You can give back a session marked above and have its share refunded
          until {giveBackByText}. You keep your place in the class.
        </Text>
      ) : null}
      {calendarUrl ? (
        <Text style={paragraph}>
          <Link href={calendarUrl} style={link}>
            Open the calendar file (.ics)
          </Link>{" "}
          to add the new dates to your calendar.
        </Text>
      ) : null}
      <Section style={buttonContainer}>
        <Button style={button} href={dashboardUrl}>
          See your class
        </Button>
      </Section>
    </EmailLayout>
  );
}
