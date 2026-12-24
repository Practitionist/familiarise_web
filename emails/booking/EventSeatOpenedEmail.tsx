import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

export interface EventSeatOpenedEmailProps {
  recipientName: string;
  planTitle: string;
  eventLabel: "webinar" | "class";
  startsText: string | null;
  checkoutUrl: string;
  /** The class was published without times and now has them all. */
  datesSet?: boolean;
  unsubscribeUrl?: string | null;
}

/** A seat opened on an event the learner asked about, or its dates were set; first to pay gets it. */
export default function EventSeatOpenedEmail({
  recipientName,
  planTitle,
  eventLabel,
  startsText,
  checkoutUrl,
  datesSet = false,
  unsubscribeUrl,
}: EventSeatOpenedEmailProps) {
  const title = datesSet ? "The dates are set" : "A seat just opened";
  return (
    <EmailLayout preview={title} unsubscribeUrl={unsubscribeUrl}>
      <Text style={heading}>{title}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      {datesSet ? (
        <Text style={paragraph}>
          The {eventLabel} <strong>{planTitle}</strong> now has its dates
          {startsText ? <>, starting {startsText}</> : null}, and it is open for
          enrolment. Nothing is held for you; first come, first served.
        </Text>
      ) : (
        <Text style={paragraph}>
          A seat opened in the {eventLabel} <strong>{planTitle}</strong>
          {startsText ? <>, starting {startsText}</> : null}. It may already be
          gone; first come, first served.
        </Text>
      )}
      <Section style={buttonContainer}>
        <Button style={button} href={checkoutUrl}>
          {datesSet ? "See the dates and enrol" : "Get this seat"}
        </Button>
      </Section>
      <Text style={paragraph}>
        {datesSet
          ? "We send this once, to everyone who asked to be told."
          : "We send this the moment a seat opens, at any hour, to everyone waiting at once."}
      </Text>
    </EmailLayout>
  );
}
