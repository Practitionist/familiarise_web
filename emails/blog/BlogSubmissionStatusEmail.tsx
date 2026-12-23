import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

const COPY = {
  CHANGES_REQUESTED: {
    subject: "Changes requested on your blog article",
    body: "Our team read your article and asks for changes. Read the note below, then send a new version from your dashboard.",
    action: "Send a new version",
  },
  APPROVED: {
    subject: "Your blog article was approved",
    body: "Our team approved your article. We will edit it, add it to the blog and tell you once it is live.",
    action: "View your submissions",
  },
  DECLINED: {
    subject: "Your blog article was declined",
    body: "Our team will not publish this article. The reason is below.",
    action: "View your submissions",
  },
  PUBLISHED: {
    subject: "Your blog article is live",
    body: "Your article is now on the Familiarise blog.",
    action: "Read your article",
  },
} as const;

export type BlogNoticeStatus = keyof typeof COPY;

export function blogSubmissionStatusSubject(status: BlogNoticeStatus): string {
  return COPY[status].subject;
}

export interface BlogSubmissionStatusEmailProps {
  recipientName?: string;
  status: BlogNoticeStatus;
  title: string;
  /** Staff's words, rendered as plain text. */
  feedback?: string | null;
  url: string;
}

// Required notice mirroring the blog-submission-status bell.
export default function BlogSubmissionStatusEmail({
  recipientName = "there",
  status,
  title,
  feedback,
  url,
}: BlogSubmissionStatusEmailProps) {
  const { subject, body, action } = COPY[status];
  // An old request for changes is not repeated once the article is live.
  const note = status === "PUBLISHED" ? null : feedback;
  return (
    <EmailLayout preview={subject} requiredNotice>
      <Text style={heading}>{subject}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      <Text style={paragraph}>
        Article: <strong>{title}</strong>
      </Text>
      <Text style={paragraph}>{body}</Text>
      {note && (
        <Text style={{ ...paragraph, whiteSpace: "pre-wrap" }}>{note}</Text>
      )}
      <Section style={buttonContainer}>
        <Button style={button} href={url}>
          {action}
        </Button>
      </Section>
    </EmailLayout>
  );
}
