/**
 * Read layer for the public organisations directory.
 *
 * Listing is not gated on `canHost` or ENABLE_HOST_ORGS: the owner-set
 * `Organization.isPublic` opt-in decides, and then whether there is anything to book.
 */

import { cache } from "react";

import prisma from "@/lib/prisma";
import { readByIds } from "@/lib/data/read-by-ids";
import {
  bookableCallsQuery,
  LISTED_EXPERT_MEMBERSHIP_WHERE,
  LISTED_ORGANISATION_WHERE,
  MEMBERSHIP_ORDER,
  orgEventPlanWhere,
  orgOneOnOnePlanWhere,
  orgProductWhere,
} from "@/lib/data/organisation-public-query";
import {
  eventPlanDiscoverableWhere,
  oneOnOnePlanDiscoverableWhere,
} from "@/lib/api/plans/visibility";
import {
  arrangeDirectory,
  callFromPaise,
  toDirectoryEntry,
  type DirectoryEntry,
} from "@/lib/explore/organisation-directory";
import {
  ORG_PEOPLE_ON_A_ROW,
  ORGANISATIONS_PER_PAGE,
  type IOrganisationFilters,
  type OrganisationsResponse,
} from "@/lib/explore/organisation-types";
import { jobLine } from "@/lib/explore/person-lines";

/** The directory is opt-in and curated, so it is ranked in memory; these bound the read. */
const ORGANISATIONS_READ = 500;
const PEOPLE_READ = 200;
const PLANS_READ = 100;
const PERSON_PLANS_READ = 10;

const personPlanTitles = {
  select: { title: true },
  take: PERSON_PLANS_READ,
} as const;

const orgPlanTitles = { select: { title: true }, take: PLANS_READ } as const;

/** Every listed organisation with its people and titles, in one joined statement. */
const readDirectory = cache(async (): Promise<DirectoryEntry[]> => {
  const rows = await prisma.organization.findMany({
    relationLoadStrategy: "join",
    where: LISTED_ORGANISATION_WHERE,
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: ORGANISATIONS_READ,
    select: {
      id: true,
      name: true,
      slug: true,
      brandingProfile: {
        select: {
          logo: true,
          description: true,
          industry: true,
          directoryType: true,
        },
      },
      orgMemberships: {
        where: LISTED_EXPERT_MEMBERSHIP_WHERE,
        orderBy: MEMBERSHIP_ORDER,
        take: PEOPLE_READ,
        select: {
          expertProfile: {
            select: {
              id: true,
              user: { select: { name: true } },
              domain: { select: { name: true } },
              consultationPlans: {
                ...bookableCallsQuery(),
                take: PERSON_PLANS_READ,
                select: {
                  title: true,
                  pricePaise: true,
                  durationInHours: true,
                },
              },
              mentorshipPlans: {
                where: oneOnOnePlanDiscoverableWhere(),
                ...personPlanTitles,
              },
              classPlans: {
                where: eventPlanDiscoverableWhere(),
                ...personPlanTitles,
              },
              webinarPlans: {
                where: eventPlanDiscoverableWhere(),
                ...personPlanTitles,
              },
            },
          },
        },
      },
      consultationPlans: { where: orgOneOnOnePlanWhere(), ...orgPlanTitles },
      mentorshipPlans: { where: orgOneOnOnePlanWhere(), ...orgPlanTitles },
      classPlans: { where: orgEventPlanWhere(), ...orgPlanTitles },
      webinarPlans: { where: orgEventPlanWhere(), ...orgPlanTitles },
      digitalProducts: { where: orgProductWhere(), ...orgPlanTitles },
    },
  });
  return rows.map(toDirectoryEntry);
});

/** The faces and job lines of the people the rows of one page show. */
async function readFaces(ids: string[]) {
  const rows = await readByIds(ids, () =>
    prisma.expertProfile.findMany({
      relationLoadStrategy: "join",
      where: { id: { in: ids } },
      select: {
        id: true,
        domain: { select: { name: true } },
        user: {
          select: {
            name: true,
            image: true,
            profileDisplayImage: true,
            workExperiences: {
              select: { title: true, company: true, isCurrent: true },
              orderBy: [{ isCurrent: "desc" }, { startDate: "desc" }],
              take: 1,
            },
          },
        },
      },
    }),
  );
  return new Map(
    rows.map(({ id, user, domain }) => {
      const job = user.workExperiences[0];
      return [
        id,
        {
          name: user.name,
          image: user.profileDisplayImage ?? user.image,
          role: job ? jobLine(job) : (domain?.name ?? ""),
        },
      ];
    }),
  );
}

export async function getOrganisationsPage(
  filters: IOrganisationFilters,
  page = 1,
  perPage = ORGANISATIONS_PER_PAGE,
): Promise<OrganisationsResponse> {
  const { entries, total, totalPages, directoryTotal, types } =
    arrangeDirectory(await readDirectory(), filters, page, perPage);
  const faces = await readFaces(
    entries.flatMap((e) =>
      e.people.slice(0, ORG_PEOPLE_ON_A_ROW).map((p) => p.id),
    ),
  );

  return {
    data: entries.map(({ words: _words, people, ...entry }) => ({
      ...entry,
      peopleCount: people.length,
      callFromPaise: callFromPaise(people),
      people: people.slice(0, ORG_PEOPLE_ON_A_ROW).flatMap((person) => {
        const face = faces.get(person.id);
        return face ? [{ ...person, ...face }] : [];
      }),
    })),
    meta: {
      total,
      page,
      limit: perPage,
      totalPages,
      directoryTotal,
      types,
    },
  };
}
