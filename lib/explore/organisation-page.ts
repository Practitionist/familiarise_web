import type { OrgDirectoryType, PlanLevel } from "@prisma/client";

import {
  callFromPaise,
  cheapestCall,
  orgOffers,
  type PersonPlans,
} from "@/lib/explore/organisation-directory";
import type { OrgCallPrice, OrgOffer } from "@/lib/explore/organisation-types";
import { jobLine, sessionLength } from "@/lib/explore/person-lines";
import { LEVEL_LABEL } from "@/lib/explore/program-facts";
import { planDurationText } from "@/lib/offerings/plan-length-copy";

/** One organisation as its public page shows it, built from the joined read. */

interface PlanRow {
  id: string;
  title: string;
  subtitle: string | null;
  description: string | null;
  pricePaise: number;
  expertProfile: { user: { name: string } } | null;
}

export interface OrgPageRow {
  id: string;
  name: string;
  canSponsor: boolean;
  brandingProfile: {
    logo: string | null;
    bannerImage: string | null;
    description: string | null;
    website: string | null;
    directoryType: OrgDirectoryType | null;
  } | null;
  orgMemberships: readonly {
    expertProfile:
      | (PersonPlans & {
          id: string;
          headline: string | null;
          experience: number | null;
          publishedRating: number | null;
          ratedReviewerCount: number;
          domain: { name: string } | null;
          user: {
            name: string;
            image: string | null;
            profileDisplayImage: string | null;
            workExperiences: {
              title: string;
              company: string;
              isCurrent: boolean;
            }[];
          };
        })
      | null;
  }[];
  consultationPlans: readonly (PlanRow & { durationInHours: number })[];
  mentorshipPlans: readonly (PlanRow & {
    totalSessions: number;
    durationInWeeks: number | null;
    durationInMonths: number;
  })[];
  classPlans: readonly (PlanRow & {
    level: PlanLevel;
    language: string;
    totalSessions: number;
    durationInMonths: number;
    classes: { schedulingPeriodStartsAt: Date | null }[];
  })[];
  webinarPlans: readonly (PlanRow & {
    level: PlanLevel;
    language: string;
    durationInHours: number;
    webinars: {
      appointment: { occurrences: { startsAt: Date }[] } | null;
    }[];
  })[];
  _count: { digitalProducts: number };
}

export interface OrgPagePerson {
  id: string;
  name: string;
  image: string | null;
  job: string;
  about: string | null;
  years: number | null;
  rating: number | null;
  reviewers: number;
  topic: string | null;
  call: OrgCallPrice | null;
}

export type OrgProgramKind = "class" | "webinar" | "mentorship" | "call";

export interface OrgProgram {
  id: string;
  kind: OrgProgramKind;
  href: string;
  title: string;
  line: string | null;
  who: string | null;
  startsAt: Date | null;
  /** The large figure of a ticket with no start date, and the words under it. */
  figure: string;
  unit: string;
  facts: string;
  pricePaise: number;
}

const PLAN_PATH: Record<OrgProgramKind, string> = {
  call: "consultations",
  mentorship: "mentorships",
  webinar: "webinars",
  class: "classes",
};

const many = (count: number, one: string) =>
  `${count} ${one}${count === 1 ? "" : "s"}`;

function program(
  kind: OrgProgramKind,
  plan: PlanRow,
  rest: Pick<OrgProgram, "startsAt" | "figure" | "unit" | "facts">,
): OrgProgram {
  return {
    id: plan.id,
    kind,
    href: `/explore/programs/plans/${PLAN_PATH[kind]}/${plan.id}`,
    title: plan.title,
    line: plan.subtitle || plan.description,
    who: plan.expertProfile?.user.name ?? null,
    pricePaise: Number(plan.pricePaise),
    ...rest,
  };
}

function duration(hours: number) {
  const [figure, ...unit] = sessionLength(hours).split(" ");
  return { figure, unit: unit.join(" ") };
}

const soonest = (dates: (Date | null | undefined)[]): Date | null =>
  dates
    .filter((d): d is Date => d instanceof Date)
    .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;

/** Dated runs first, soonest first; the rest keep the order they were read in. */
const byStart = (a: OrgProgram, b: OrgProgram) =>
  (a.startsAt?.getTime() ?? Infinity) - (b.startsAt?.getTime() ?? Infinity) ||
  0;

function programsOf(row: OrgPageRow): OrgProgram[] {
  return [
    ...row.classPlans.map((p) =>
      program("class", p, {
        startsAt: soonest(p.classes.map((c) => c.schedulingPeriodStartsAt)),
        figure: String(p.totalSessions),
        unit: p.totalSessions === 1 ? "session" : "sessions",
        facts: `${many(p.totalSessions, "session")} over ${many(p.durationInMonths, "month")} · ${LEVEL_LABEL[p.level]} · ${p.language}`,
      }),
    ),
    ...row.webinarPlans.map((p) =>
      program("webinar", p, {
        startsAt: soonest(
          p.webinars.map((w) => w.appointment?.occurrences[0]?.startsAt),
        ),
        ...duration(p.durationInHours),
        facts: `One live session · ${LEVEL_LABEL[p.level]} · ${p.language}`,
      }),
    ),
    ...row.mentorshipPlans.map((p) =>
      program("mentorship", p, {
        startsAt: null,
        figure: String(p.totalSessions),
        unit: p.totalSessions === 1 ? "session" : "sessions",
        facts: `${many(p.totalSessions, "session")} over ${planDurationText(p)}`,
      }),
    ),
    ...row.consultationPlans.map((p) =>
      program("call", p, {
        startsAt: null,
        ...duration(p.durationInHours),
        facts: `One ${sessionLength(p.durationInHours)} call`,
      }),
    ),
  ].sort(byStart);
}

export interface OrgPageData {
  id: string;
  name: string;
  canSponsor: boolean;
  logo: string | null;
  banner: string | null;
  description: string | null;
  website: string | null;
  directoryType: OrgDirectoryType | null;
  people: OrgPagePerson[];
  programs: OrgProgram[];
  offers: OrgOffer[];
  topics: string[];
  callFromPaise: number | null;
}

export function toOrgPage(row: OrgPageRow): OrgPageData {
  const experts = row.orgMemberships.flatMap((m) =>
    m.expertProfile ? [m.expertProfile] : [],
  );
  const people = experts.map((e): OrgPagePerson => {
    const job = e.user.workExperiences[0];
    return {
      id: e.id,
      name: e.user.name,
      image: e.user.profileDisplayImage ?? e.user.image,
      job: job ? jobLine(job) : (e.domain?.name ?? ""),
      about: e.headline,
      years: e.experience,
      rating: e.publishedRating,
      reviewers: e.ratedReviewerCount,
      topic: e.domain?.name ?? null,
      call: cheapestCall(e.consultationPlans),
    };
  });

  return {
    id: row.id,
    name: row.name,
    canSponsor: row.canSponsor,
    logo: row.brandingProfile?.logo ?? null,
    banner: row.brandingProfile?.bannerImage ?? null,
    description: row.brandingProfile?.description ?? null,
    website: row.brandingProfile?.website ?? null,
    directoryType: row.brandingProfile?.directoryType ?? null,
    people,
    programs: programsOf(row),
    offers: orgOffers(experts, {
      call: row.consultationPlans.length,
      mentorship: row.mentorshipPlans.length,
      class: row.classPlans.length,
      webinar: row.webinarPlans.length,
      product: row._count.digitalProducts,
    }),
    topics: [...new Set(people.flatMap((p) => (p.topic ? [p.topic] : [])))],
    callFromPaise: callFromPaise(people),
  };
}
