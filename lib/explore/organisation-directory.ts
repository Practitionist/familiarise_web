import type { OrgDirectoryType } from "@prisma/client";

import { ORG_DIRECTORY_TYPES } from "@/lib/explore/organisation-filters";
import {
  ORG_BOOKABLE,
  type IOrganisationFilters,
  type OrgBookable,
  type OrgCallPrice,
  type OrgOffer,
} from "@/lib/explore/organisation-types";

/** The pure rules of the public organisation pages, shared by the list and the organisation's page. */

interface Titled {
  title: string;
}

/** A person's bookable plans, as both readers select them. */
export interface PersonPlans {
  consultationPlans: readonly OrgCallPrice[];
  mentorshipPlans: readonly unknown[];
  classPlans: readonly unknown[];
  webinarPlans: readonly unknown[];
}

/** How many bookable plans and products the organisation owns. */
export type OrgOwnCounts = Record<OrgBookable, number>;

/** The one price rule of both pages: the cheapest bookable one-to-one call with this person. */
export function cheapestCall(
  plans: readonly OrgCallPrice[],
): OrgCallPrice | null {
  let cheapest: OrgCallPrice | null = null;
  for (const plan of plans) {
    const pricePaise = Number(plan.pricePaise);
    if (cheapest === null || pricePaise < cheapest.pricePaise) {
      cheapest = { pricePaise, durationInHours: plan.durationInHours };
    }
  }
  return cheapest;
}

export function callFromPaise(
  people: readonly { call: OrgCallPrice | null }[],
): number | null {
  const prices = people.flatMap((p) => (p.call ? [p.call.pricePaise] : []));
  return prices.length ? Math.min(...prices) : null;
}

/** What a visitor can book here. An organisation with none is left out of the list. */
export function orgOffers(
  people: readonly PersonPlans[],
  own: OrgOwnCounts,
): OrgOffer[] {
  const byPeople: Record<OrgBookable, boolean> = {
    call: people.some((p) => p.consultationPlans.length > 0),
    mentorship: people.some((p) => p.mentorshipPlans.length > 0),
    class: people.some((p) => p.classPlans.length > 0),
    webinar: people.some((p) => p.webinarPlans.length > 0),
    product: false,
  };
  return ORG_BOOKABLE.filter((kind) => byPeople[kind] || own[kind] > 0).map(
    (kind) => ({ kind, count: own[kind] }),
  );
}

/** One listed organisation as the directory read selects it. */
export interface DirectoryRow {
  id: string;
  name: string;
  slug: string;
  brandingProfile: {
    logo: string | null;
    description: string | null;
    industry: string | null;
    directoryType: OrgDirectoryType | null;
  } | null;
  orgMemberships: readonly {
    expertProfile: {
      id: string;
      user: { name: string };
      domain: { name: string } | null;
      consultationPlans: readonly (OrgCallPrice & Titled)[];
      mentorshipPlans: readonly Titled[];
      classPlans: readonly Titled[];
      webinarPlans: readonly Titled[];
    } | null;
  }[];
  consultationPlans: readonly Titled[];
  mentorshipPlans: readonly Titled[];
  classPlans: readonly Titled[];
  webinarPlans: readonly Titled[];
  digitalProducts: readonly Titled[];
}

export interface DirectoryEntry {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  description: string | null;
  directoryType: OrgDirectoryType | null;
  people: { id: string; call: OrgCallPrice | null }[];
  offers: OrgOffer[];
  /** Everything a search looks through, in lower case. */
  words: string;
}

export function toDirectoryEntry(row: DirectoryRow): DirectoryEntry {
  const people = row.orgMemberships.flatMap((m) =>
    m.expertProfile ? [m.expertProfile] : [],
  );
  const offers = orgOffers(people, {
    call: row.consultationPlans.length,
    mentorship: row.mentorshipPlans.length,
    class: row.classPlans.length,
    webinar: row.webinarPlans.length,
    product: row.digitalProducts.length,
  });
  const titled: readonly Titled[] = [
    ...row.consultationPlans,
    ...row.mentorshipPlans,
    ...row.classPlans,
    ...row.webinarPlans,
    ...row.digitalProducts,
    ...people.flatMap((p) => [
      ...p.consultationPlans,
      ...p.mentorshipPlans,
      ...p.classPlans,
      ...p.webinarPlans,
    ]),
  ];
  const words = [
    row.name,
    row.brandingProfile?.description,
    row.brandingProfile?.industry,
    ...people.flatMap((p) => [p.user.name, p.domain?.name]),
    ...titled.map((t) => t.title),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    logo: row.brandingProfile?.logo ?? null,
    description: row.brandingProfile?.description ?? null,
    directoryType: row.brandingProfile?.directoryType ?? null,
    people: people.map((p) => ({
      id: p.id,
      call: cheapestCall(p.consultationPlans),
    })),
    offers,
    words,
  };
}

const byName = (a: DirectoryEntry, b: DirectoryEntry) =>
  a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
const byPeople = (a: DirectoryEntry, b: DirectoryEntry) =>
  b.people.length - a.people.length || byName(a, b);

const ORDER = {
  az: byName,
  people: byPeople,
  best: (a: DirectoryEntry, b: DirectoryEntry) =>
    b.offers.length - a.offers.length || byPeople(a, b),
};

/** Filters, sorts and pages the listed organisations. */
export function arrangeDirectory(
  entries: readonly DirectoryEntry[],
  filters: IOrganisationFilters,
  page: number,
  perPage: number,
) {
  const directory = entries.filter((e) => e.offers.length > 0);
  const terms = filters.search.toLowerCase().split(/\s+/).filter(Boolean);
  const matching = directory
    .filter(
      (e) =>
        (filters.types.length === 0 ||
          (e.directoryType !== null &&
            filters.types.includes(e.directoryType))) &&
        (!filters.book || e.offers.some((o) => o.kind === filters.book)) &&
        terms.every((term) => e.words.includes(term)),
    )
    .sort(ORDER[filters.sort]);

  return {
    entries: matching.slice((page - 1) * perPage, page * perPage),
    total: matching.length,
    totalPages: Math.max(1, Math.ceil(matching.length / perPage)),
    directoryTotal: directory.length,
    types: ORG_DIRECTORY_TYPES.filter((type) =>
      directory.some((e) => e.directoryType === type),
    ),
  };
}
