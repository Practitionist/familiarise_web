import Image from "next/image";
import Link from "next/link";
import { BadgeCheck } from "lucide-react";

import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { TEXT_LINK } from "@/components/explore/details/styles";
import { formatRole } from "@/components/collaborators/format";
import { CompanyLogo } from "@/components/ui/company-logo";
import { reviewerCountLabel } from "@/lib/reviews-display";
import { cn } from "@/utils/tailwind";
import type { ICollaboratorInfo } from "../types";

export interface PlanHost {
  id: string;
  verificationStatus?: string | null;
  headline?: string | null;
  experience?: number | null;
  languages?: string[];
  publishedRating?: number | null;
  ratedReviewerCount?: number;
  user: {
    name: string | null;
    image?: string | null;
    workExperiences?: { company: string; companyDomain: string | null }[];
  };
}

/** Only a verified profile has an expert page the public can open. */
export function hasPublicExpertPage(
  profile: { verificationStatus?: string | null } | null | undefined,
): boolean {
  return profile?.verificationStatus === "VERIFIED";
}

/** Only what the profile carries; an empty line is left out. */
function factsOf(profile: PlanHost): string {
  const { experience, publishedRating, ratedReviewerCount } = profile;
  return [
    experience
      ? `${experience} ${experience === 1 ? "year’s" : "years’"} experience`
      : null,
    publishedRating && ratedReviewerCount
      ? `★ ${publishedRating.toFixed(1)} from ${reviewerCountLabel(ratedReviewerCount)}`
      : null,
    profile.languages?.join(", ") || null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function Person({
  profile,
  role,
  lead,
}: Readonly<{ profile: PlanHost; role: string; lead: boolean }>) {
  const { user } = profile;
  const facts = factsOf(profile);
  const size = lead ? 112 : 72;
  const companies = [
    ...new Map(
      (user.workExperiences ?? []).map((job) => [job.company, job]),
    ).values(),
  ];
  return (
    <li className="flex min-w-0 flex-col items-start gap-4 border-t-[1.5px] border-page-line py-6 md:flex-row">
      {user.image && (
        <Image
          src={user.image}
          alt=""
          width={size}
          height={size}
          className="flex-none rounded-full object-cover"
          style={{ width: size, height: size }}
        />
      )}
      <div className="min-w-0 break-words">
        <h3 className="flex items-center gap-2 font-headline text-[clamp(1.5rem,1.8vw,2.25rem)] font-extrabold leading-tight tracking-[-0.03em]">
          {user.name}
          {hasPublicExpertPage(profile) && (
            <BadgeCheck
              role="img"
              aria-label="Verified"
              className="h-5 w-5 flex-none text-page-deep"
            />
          )}
        </h3>
        <p className="font-bold">{role}</p>
        {profile.headline && <p>{profile.headline}</p>}
        {companies.length > 0 && (
          <ul className="my-2.5 flex flex-wrap gap-x-5 gap-y-2.5">
            {companies.map((job) => (
              <li
                key={job.company}
                className="flex items-center gap-2 text-[0.9375rem] font-semibold"
              >
                <CompanyLogo
                  companyName={job.company}
                  companyDomain={job.companyDomain ?? undefined}
                  size={26}
                />
                {job.company}
              </li>
            ))}
          </ul>
        )}
        {facts && <p className="text-[0.9375rem] text-zinc-600">{facts}</p>}
        {hasPublicExpertPage(profile) && (
          <Link href={`/explore/experts/${profile.id}`} className={TEXT_LINK}>
            View {user.name}’s full profile
          </Link>
        )}
      </div>
    </li>
  );
}

/**
 * The people who run a plan: its host, then every accepted collaborator with
 * their role. A profile links to the expert page only when that page is public.
 */
export function CoHostList({
  host,
  hostWord = "host",
  hostRole = "Host",
  collaborators = [],
}: Readonly<{
  host?: PlanHost | null;
  /** "teacher" or "host", as the heading names the first person. */
  hostWord?: string;
  hostRole?: string;
  collaborators?: ICollaboratorInfo[];
}>) {
  const team = collaborators.filter((c) => c.expertProfile.id !== host?.id);
  const people = (host ? 1 : 0) + team.length;
  if (people === 0) return null;
  let title = "The team";
  if (host)
    title = team.length ? `Your ${hostWord} and team` : `Your ${hostWord}`;
  return (
    <DetailsSection id="people" title={title} full>
      <ul
        className={cn(
          "grid gap-x-9 border-b-[1.5px] border-page-line",
          people > 1 && "xl:grid-cols-2",
          people > 2 && "[@media(min-width:2000px)]:grid-cols-3",
        )}
      >
        {host && <Person profile={host} role={hostRole} lead />}
        {team.map((collab) => (
          <Person
            key={collab.id}
            profile={collab.expertProfile}
            role={formatRole(collab.role)}
            lead={false}
          />
        ))}
      </ul>
    </DetailsSection>
  );
}
