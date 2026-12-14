"use client";

import { formatDistanceToNow } from "date-fns";
import Link from "next/link";
import type { ReactNode } from "react";

import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import {
  KeyValueList,
  Section,
  type KeyValueItem,
} from "@/components/dashboard/Section";
import { Button } from "@/components/ui/button";
import type { VerificationItem } from "@/lib/backoffice/people-list-schemas";
import { OperatorTime } from "@/lib/time/operator-time";
import { linkedinProfileUrlSchema } from "@/schemas/user";
import { calendarYear } from "@/utils/calendar-day";

type Applicant = VerificationItem["consultant"];

interface BackgroundEntry {
  id: string;
  title: string;
  where: string;
  when: ReactNode;
}

const workEntries = (applicant: Applicant): BackgroundEntry[] =>
  applicant.workExperiences.map((work) => {
    const end = work.endDate ? String(calendarYear(work.endDate)) : "";
    return {
      id: work.id,
      title: work.title,
      where: work.company,
      when: `${calendarYear(work.startDate)} to ${work.current ? "present" : end}`,
    };
  });

const educationEntries = (applicant: Applicant): BackgroundEntry[] =>
  applicant.education.map((education) => ({
    id: education.id,
    title: education.field
      ? `${education.degree} in ${education.field}`
      : education.degree,
    where: education.institution,
    // A missing start year arrives as 0.
    when: education.startYear
      ? `${education.startYear} to ${education.endYear ?? "present"}`
      : String(education.endYear ?? ""),
  }));

const certificationEntries = (applicant: Applicant): BackgroundEntry[] =>
  applicant.certifications.map((certification) => ({
    id: certification.id,
    title: certification.name,
    where: certification.issuer,
    when: (
      <>
        Issued <OperatorTime value={certification.issueDate} kind="date" />
      </>
    ),
  }));

/** What the applicant says about themselves, as label and value. */
function claimedItems(application: VerificationItem): KeyValueItem[] {
  const applicant = application.consultant;
  const items: KeyValueItem[] = [
    {
      label: "Email",
      value: <CopyId value={applicant.email} label="Email" />,
    },
  ];
  if (applicant.linkedinUrl) {
    // The stored value is what the applicant typed: it is a link only as a
    // LinkedIn profile on https, and plain text otherwise.
    const profile = linkedinProfileUrlSchema.safeParse(applicant.linkedinUrl);
    items.push({
      label: "LinkedIn",
      value: profile.success ? (
        <a
          href={profile.data}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-4 hover:text-foreground"
        >
          LinkedIn profile
        </a>
      ) : (
        <span className="break-all">{applicant.linkedinUrl}</span>
      ),
    });
  }
  items.push({
    label: "Applied as",
    value: applicant.domain || "No field chosen",
    hint:
      applicant.subDomains.length > 0
        ? applicant.subDomains.map((sub) => sub.name).join(", ")
        : undefined,
  });
  if (applicant.experience !== null) {
    items.push({
      label: "Experience",
      value: `${applicant.experience} years`,
    });
  }
  if (applicant.headline) {
    items.push({ label: "Headline", value: applicant.headline });
  }
  items.push({
    label: "Submitted",
    value: <OperatorTime value={application.submittedAt} />,
    hint: `${formatDistanceToNow(new Date(application.submittedAt))} ago`,
  });
  return items;
}

function TextBlock({
  title,
  text,
}: Readonly<{ title: string; text: string | null }>) {
  if (!text) return null;
  return (
    <div className="space-y-1 text-sm">
      <p className="font-medium text-foreground">{title}</p>
      <p className="whitespace-pre-wrap break-words text-muted-foreground">
        {text}
      </p>
    </div>
  );
}

function Background({
  title,
  entries,
}: Readonly<{ title: string; entries: BackgroundEntry[] }>) {
  if (entries.length === 0) return null;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-medium text-foreground">
        {title} ({entries.length})
      </summary>
      <ul className="mt-2 space-y-2">
        {entries.map((entry) => (
          <li key={entry.id}>
            <p className="text-foreground">{entry.title}</p>
            <p className="text-muted-foreground">{entry.where}</p>
            <p className="text-xs text-muted-foreground">{entry.when}</p>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** What the applicant claims: who they are, what they applied as, and the background on their profile. */
export function ApplicationDetails({
  application,
  accountHref,
}: Readonly<{
  application: VerificationItem;
  /** The applicant's account page, when the viewer may open it. */
  accountHref?: string;
}>) {
  const applicant = application.consultant;
  return (
    <Section
      variant="card"
      title="Claimed details"
      actions={
        accountHref ? (
          <Button variant="outline" size="sm" asChild>
            <Link href={accountHref}>Open account</Link>
          </Button>
        ) : null
      }
    >
      <div className="space-y-4">
        <KeyValueList items={claimedItems(application)} />
        <TextBlock title="Note from the applicant" text={application.notes} />
        <TextBlock title="Bio" text={applicant.bio} />
        <TextBlock title="Summary" text={applicant.description} />
        <Background title="Work experience" entries={workEntries(applicant)} />
        <Background title="Education" entries={educationEntries(applicant)} />
        <Background
          title="Certifications"
          entries={certificationEntries(applicant)}
        />
      </div>
    </Section>
  );
}
