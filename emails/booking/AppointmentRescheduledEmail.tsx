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

export type RescheduleEmailOutcome =
  "PROPOSED" | "MOVED" | "DECLINED" | "WITHDRAWN" | "EXPIRED" | "RELEASED";

export interface AppointmentRescheduledEmailProps {
  outcome: RescheduleEmailOutcome;
  recipientName: string;
  appointmentType: string;
  /** Pre-formatted in the recipient's zone. */
  oldStartsAtText?: string;
  newStartsAtText?: string;
  proposedBy?: string;
  /** RELEASED with no one to set a new time (a trial): how the booking ends. */
  endsText?: string;
  /** RELEASED: a new time was only asked for; the session keeps its own until one is set. */
  keepsTime?: boolean;
  /** PROPOSED only; when absent the copy says "before it lapses". */
  respondByText?: string;
  /** MOVED by a host: the free full-refund leave ends then (recipient's zone). */
  leaveByText?: string;
  /** MOVED: the recipient already holds another session at the new time. */
  clash?: boolean;
  /** MOVED: only the listed class sessions moved; the others keep their times. */
  onlySessions?: boolean;
  /** MOVED: a moved session's own share may be taken back until it starts. */
  shareBack?: boolean;
  /** A series move: the listed sessions (at most ten, recipient's zone) and how many more moved. */
  moves?: { fromText: string; toText: string }[];
  moreMoves?: number;
  /** MOVED, learners only: the signed .ics that moves the entry they already have. */
  calendarUrl?: string | null;
  dashboardUrl: string;
  unsubscribeUrl?: string | null;
}

const OTHERS_STAY = "The other sessions keep their times.";
const SHARE_BACK =
  "Can't make it? Keep your seat and take that session's share back until it starts";

// #1653 — PROPOSED is the time-boxed P0; the other five share one short
// informational body, mirroring the in-app branching in lib/novu/templates/b2c.ts.
function informationalBody(props: AppointmentRescheduledEmailProps): string {
  const { outcome, appointmentType, oldStartsAtText, newStartsAtText } = props;
  const stays = oldStartsAtText ? `; it stays on ${oldStartsAtText}` : "";
  switch (outcome) {
    case "MOVED":
      return [
        `${props.onlySessions ? "One session of your" : "Your"} ${appointmentType} moved from ${oldStartsAtText ?? "its earlier time"} to ${newStartsAtText ?? "a new time"}.`,
        props.onlySessions ? OTHERS_STAY : "",
        props.clash ? "You already have a session then." : "",
        props.shareBack
          ? `${SHARE_BACK}${newStartsAtText ? ` on ${newStartsAtText}` : ""}.`
          : "",
        props.leaveByText
          ? `Keep your seat — nothing to do. Can't make it? Leave with a full refund until ${props.leaveByText}.`
          : "",
      ]
        .filter(Boolean)
        .join(" ");
    case "RELEASED": {
      if (props.keepsTime) {
        const keeps = oldStartsAtText
          ? `stays on ${oldStartsAtText}`
          : "keeps its time";
        return `A new time was asked for your ${appointmentType}. It ${keeps} until a new time is set.`;
      }
      const when = oldStartsAtText ? ` on ${oldStartsAtText}` : "";
      return `The ${appointmentType}${when} was released. ${props.endsText ?? "The expert sets the new time next."}`;
    }
    case "DECLINED":
      return `The proposed new time for your ${appointmentType} was declined${stays}.`;
    // #1846 — nobody answered, so the original booking was restored.
    case "EXPIRED":
      return `The proposed new time for your ${appointmentType} expired, so your original time stands${oldStartsAtText ? `: ${oldStartsAtText}` : ""}.`;
    default:
      return `The proposed new time for your ${appointmentType} was withdrawn, so your original time stands${oldStartsAtText ? `: ${oldStartsAtText}` : ""}.`;
  }
}

const TITLES: Record<RescheduleEmailOutcome, (t: string) => string> = {
  PROPOSED: (t) => `New time proposed for your ${t}`,
  MOVED: (t) => `Your ${t} has moved`,
  RELEASED: (t) => `Your ${t} time was released`,
  DECLINED: (t) => `Proposed time declined for your ${t}`,
  WITHDRAWN: (t) => `Reschedule request withdrawn for your ${t}`,
  EXPIRED: (t) => `Your ${t} keeps its original time`,
};

export default function AppointmentRescheduledEmail(
  props: AppointmentRescheduledEmailProps,
) {
  const {
    outcome,
    recipientName,
    appointmentType,
    oldStartsAtText,
    newStartsAtText,
    proposedBy,
    respondByText,
    dashboardUrl,
    unsubscribeUrl,
  } = props;
  let title = TITLES[outcome](appointmentType);
  if (outcome === "MOVED" && props.onlySessions) {
    title = `A session of your ${appointmentType} has moved`;
  } else if (outcome === "RELEASED" && props.keepsTime) {
    title = `New time asked for your ${appointmentType}`;
  }
  return (
    <EmailLayout preview={title} unsubscribeUrl={unsubscribeUrl}>
      <Text style={heading}>{title}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      {outcome === "PROPOSED" ? (
        <>
          <Text style={paragraph}>
            {proposedBy ?? "The other party"} proposed a new time for your{" "}
            {appointmentType}: <strong>{newStartsAtText}</strong> instead of{" "}
            {oldStartsAtText}.
          </Text>
          <Text style={paragraph}>
            Please accept or decline it{" "}
            {respondByText ? (
              <>
                by <strong>{respondByText}</strong>
              </>
            ) : (
              "before it lapses"
            )}
            . Until it is accepted the booking keeps its original time, and if
            nobody answers in time nothing changes.
          </Text>
        </>
      ) : outcome === "MOVED" && props.moves && props.moves.length > 1 ? (
        <>
          <Text style={paragraph}>
            These sessions of your {appointmentType} moved:
          </Text>
          {props.moves.map((move) => (
            <Text key={`${move.fromText}|${move.toText}`} style={paragraph}>
              {move.fromText} → <strong>{move.toText}</strong>
            </Text>
          ))}
          {props.moreMoves ? (
            <Text style={paragraph}>and {props.moreMoves} more.</Text>
          ) : null}
          <Text style={paragraph}>
            {[
              props.onlySessions ? OTHERS_STAY : "",
              props.clash ? "You already have a session at a new time." : "",
              props.shareBack ? `${SHARE_BACK}.` : "",
              props.leaveByText
                ? `Keep your seat — nothing to do. Can't make it? Leave with a full refund until ${props.leaveByText}.`
                : "",
            ]
              .filter(Boolean)
              .join(" ") || "Nothing else changes."}
          </Text>
        </>
      ) : (
        <Text style={paragraph}>{informationalBody(props)}</Text>
      )}
      {props.calendarUrl ? (
        <Text style={paragraph}>
          Is it in your calendar?{" "}
          <Link href={props.calendarUrl} style={link}>
            Open this calendar file (.ics)
          </Link>{" "}
          to move it to the new time. If you added it with our Google Calendar
          link, change that entry yourself.
        </Text>
      ) : null}
      <Section style={buttonContainer}>
        <Button style={button} href={dashboardUrl}>
          {outcome === "PROPOSED" ? "Review the new time" : "View booking"}
        </Button>
      </Section>
    </EmailLayout>
  );
}
