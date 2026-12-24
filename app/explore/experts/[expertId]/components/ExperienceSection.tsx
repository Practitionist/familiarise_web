"use client";

import type { ReactNode } from "react";
import { CompanyLogo } from "@/components/ui/company-logo";
import { InstitutionLogo } from "@/components/ui/institution-logo";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { TEXT_LINK } from "@/components/explore/details/styles";
import { WorkExperience, Education } from "@prisma/client";
import type { ExpertDetailData } from "../types";
import { ACHIEVEMENT_TYPE_LABELS } from "@/lib/labels/achievement-labels";
import { webHref } from "@/schemas/url";
import { formatCalendarMonthYear } from "@/utils/calendar-day";

type PublicCertification = ExpertDetailData["user"]["certifications"][number];

interface ExperienceSectionProps {
  workExperiences: WorkExperience[];
  education: Education[];
  certifications: PublicCertification[];
  achievements: ExpertDetailData["achievements"];
}

function formatDate(date: Date | null | undefined): string {
  return date ? formatCalendarMonthYear(date) : "";
}

function formatDateRange(
  startDate: Date | null | undefined,
  endDate: Date | null | undefined,
  isCurrent?: boolean,
): string {
  const start = formatDate(startDate);
  if (isCurrent) return `${start} - Present`;
  const end = formatDate(endDate);
  return end ? `${start} - ${end}` : start;
}

function formatYearRange(
  startYear: number | null,
  endYear: number | null,
): string {
  if (!startYear && !endYear) return "";
  if (!endYear) return `${startYear} - Present`;
  if (!startYear) return `${endYear}`;
  return `${startYear} - ${endYear}`;
}

/** One dated entry: its dates, its logo and what it was. */
function TimelineEntry({
  when,
  note,
  logo,
  title,
  by,
  children,
}: Readonly<{
  when: string;
  note?: string | null;
  logo: ReactNode;
  title: string;
  by: string;
  children?: ReactNode;
}>) {
  return (
    <li className="grid grid-cols-[3.25rem_minmax(0,1fr)] gap-x-[1.125rem] gap-y-3 border-t-[1.5px] border-page-line py-6 last:border-b-[1.5px] md:grid-cols-[9.375rem_3.25rem_minmax(0,1fr)]">
      <p className="col-start-2 row-start-1 text-[0.9375rem] font-bold text-page-deep md:col-start-1">
        {when}
        {note && (
          <span className="block font-normal text-zinc-600">{note}</span>
        )}
      </p>
      <div className="col-start-1 row-start-1 md:col-start-2">{logo}</div>
      <div className="col-span-2 min-w-0 break-words md:col-span-1 md:col-start-3 md:row-start-1">
        <h3 className="text-xl font-bold leading-snug">{title}</h3>
        <p className="font-semibold">{by}</p>
        {children}
      </div>
    </li>
  );
}

const DETAIL = "mt-1.5 whitespace-pre-line text-[0.9375rem] text-zinc-600";

/** Experience, Education, Certifications and Achievements: each a section of its own, only when it has entries. */
export function ExperienceSection({
  workExperiences,
  education,
  certifications,
  achievements,
}: ExperienceSectionProps) {
  // Current roles first, then the newest start.
  const jobs = [...workExperiences].sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return new Date(b.startDate).getTime() - new Date(a.startDate).getTime();
  });
  const studies = [...education].sort(
    (a, b) => (b.endYear || 9999) - (a.endYear || 9999),
  );
  const certs = [...certifications].sort(
    (a, b) => new Date(b.issueDate).getTime() - new Date(a.issueDate).getTime(),
  );

  return (
    <>
      {jobs.length > 0 && (
        <DetailsSection id="experience" title="Experience" count={jobs.length}>
          <ul>
            {jobs.map((job) => (
              <TimelineEntry
                key={job.id}
                when={formatDateRange(
                  job.startDate,
                  job.endDate,
                  job.isCurrent,
                )}
                note={job.location}
                logo={
                  <CompanyLogo
                    companyName={job.company}
                    companyDomain={job.companyDomain ?? undefined}
                    size={52}
                  />
                }
                title={job.title}
                by={job.company}
              >
                {job.description && <p className={DETAIL}>{job.description}</p>}
              </TimelineEntry>
            ))}
          </ul>
        </DetailsSection>
      )}
      {studies.length > 0 && (
        <DetailsSection id="education" title="Education" count={studies.length}>
          <ul>
            {studies.map((study) => (
              <TimelineEntry
                key={study.id}
                when={formatYearRange(study.startYear, study.endYear)}
                logo={
                  <InstitutionLogo
                    institutionName={study.institution}
                    institutionDomain={study.institutionDomain ?? undefined}
                    size={52}
                  />
                }
                title={study.degree}
                by={study.institution}
              >
                {(study.fieldOfStudy || study.grade) && (
                  <p className={DETAIL}>
                    {[
                      study.fieldOfStudy,
                      study.grade && `Grade: ${study.grade}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                )}
                {study.activities && (
                  <p className={DETAIL}>{study.activities}</p>
                )}
              </TimelineEntry>
            ))}
          </ul>
        </DetailsSection>
      )}
      {certs.length > 0 && (
        <DetailsSection
          id="certifications"
          title="Certifications"
          count={certs.length}
        >
          <ul>
            {certs.map((cert) => {
              const credential = webHref(cert.credentialUrl);
              return (
                <TimelineEntry
                  key={cert.id}
                  when={
                    cert.issueDate ? `Issued ${formatDate(cert.issueDate)}` : ""
                  }
                  note={
                    cert.expiryDate
                      ? `Expires ${formatDate(cert.expiryDate)}`
                      : null
                  }
                  logo={
                    <CompanyLogo
                      companyName={cert.issuingOrganization}
                      size={52}
                    />
                  }
                  title={cert.name}
                  by={cert.issuingOrganization}
                >
                  {/* The file itself is private to its owner and verification staff. */}
                  {(cert.credentialId || cert.documentOnFile) && (
                    <p className={DETAIL}>
                      {cert.credentialId && (
                        <span>Credential ID {cert.credentialId}</span>
                      )}
                      {cert.credentialId && cert.documentOnFile && " · "}
                      {cert.documentOnFile && <span>Document on file</span>}
                    </p>
                  )}
                  {credential && (
                    <a
                      href={credential}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`${TEXT_LINK} text-[0.9375rem]`}
                    >
                      Show credential
                    </a>
                  )}
                </TimelineEntry>
              );
            })}
          </ul>
        </DetailsSection>
      )}
      {achievements.length > 0 && (
        <DetailsSection
          id="achievements"
          title="Achievements"
          count={achievements.length}
        >
          <ul>
            {achievements.map((item) => {
              const link = webHref(item.url);
              return (
                <li
                  key={item.id}
                  className="grid gap-x-[1.125rem] gap-y-1 border-t-[1.5px] border-page-line py-6 last:border-b-[1.5px] md:grid-cols-[9.375rem_minmax(0,1fr)]"
                >
                  <p className="text-[0.9375rem] font-bold text-page-deep">
                    {item.achievementType !== "OTHER" &&
                      ACHIEVEMENT_TYPE_LABELS[item.achievementType]}
                  </p>
                  <div className="min-w-0 break-words">
                    <h3 className="text-xl font-bold leading-snug">
                      {item.title}
                    </h3>
                    {item.description && (
                      <p className={DETAIL}>{item.description}</p>
                    )}
                    {link && (
                      <a
                        href={link}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`${TEXT_LINK} text-[0.9375rem]`}
                      >
                        Take a look
                        <span className="sr-only"> at {item.title}</span>
                      </a>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </DetailsSection>
      )}
    </>
  );
}
