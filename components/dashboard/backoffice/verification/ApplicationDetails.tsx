"use client";

import { formatDistanceToNow } from "date-fns";
import type { ReactNode } from "react";

import {
  Lines,
  type Line,
} from "@/components/dashboard/backoffice/record-parts";
import { Panel } from "@/components/dashboard/Panel";
import type { VerificationItem } from "@/lib/backoffice/people-list-schemas";
import { OperatorTime } from "@/lib/time/operator-time";
import { linkedinProfileUrlSchema } from "@/schemas/user";
import { calendarYear } from "@/utils/calendar-day";

type Applicant = VerificationItem["expert"];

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

/** Work, study and certificates, every entry, as one value of its line. */
const entryList = (entries: BackgroundEntry[]) => (
  <span className="block space-y-1.5">
    {entries.map((entry) => (
      <span key={entry.id} className="block">
        {entry.title}, {entry.where}
        <span className="block text-xs text-muted-foreground">
          {entry.when}
        </span>
      </span>
    ))}
  </span>
);

function linkedinValue(stored: string): ReactNode {
  // The stored value is what the applicant typed: it is a link only as a
  // LinkedIn profile on https, and plain text otherwise.
  const profile = linkedinProfileUrlSchema.safeParse(stored);
  if (!profile.success) return <span className="break-all">{stored}</span>;
  return (
    <a
      href={profile.data}
      target="_blank"
      rel="noopener noreferrer"
      className="font-medium underline underline-offset-4"
    >
      LinkedIn profile
    </a>
  );
}

/** What the applicant says about themselves, as label and value lines. */
function claimedLines(application: VerificationItem): (Line | false | null)[] {
  const applicant = application.expert;
  const work = workEntries(applicant);
  const study = educationEntries(applicant);
  const certificates = certificationEntries(applicant);
  return [
    ["Applied as", applicant.domain || "No field chosen"],
    applicant.subDomains.length > 0 && [
      "Focus",
      applicant.subDomains.map((sub) => sub.name).join(", "),
    ],
    applicant.experience !== null && [
      "Experience",
      `${applicant.experience} years`,
    ],
    applicant.headline ? ["Headline", applicant.headline] : null,
    applicant.linkedinUrl
      ? ["LinkedIn", linkedinValue(applicant.linkedinUrl)]
      : null,
    work.length > 0 && ["Work", entryList(work)],
    study.length > 0 && ["Studied", entryList(study)],
    certificates.length > 0 && ["Certificates", entryList(certificates)],
    [
      "Sent",
      <OperatorTime key="sent" value={application.submittedAt} />,
      `${formatDistanceToNow(new Date(application.submittedAt))} ago`,
    ],
  ];
}

function TextPanel({
  title,
  text,
}: Readonly<{ title: string; text: string | null }>) {
  if (!text) return null;
  return (
    <Panel title={title} padded>
      <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
        {text}
      </p>
    </Panel>
  );
}

/** What the applicant claims: what they applied as, their background and their own words. */
export function ApplicationDetails({
  application,
}: Readonly<{ application: VerificationItem }>) {
  const applicant = application.expert;
  const first = (applicant.name || applicant.email).split(" ")[0];
  return (
    <>
      <Panel title={`What ${first} says`}>
        <Lines items={claimedLines(application)} />
      </Panel>
      <TextPanel title="Their note" text={application.notes} />
      <TextPanel title="Bio" text={applicant.bio} />
      <TextPanel title="Summary" text={applicant.description} />
    </>
  );
}
