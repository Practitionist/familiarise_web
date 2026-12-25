import { OrgDirectoryType } from "@prisma/client";
import { z } from "zod";

/** Client-safe types for the organisation directory: nothing here may import the database. */

export const ORGANISATIONS_PER_PAGE = 8;
/** From this many listed organisations, the list has a search box, filters and a sort. */
export const ORG_TOOLS_FROM = 12;
/** How many people a row of the list shows. */
export const ORG_PEOPLE_ON_A_ROW = 4;

export const ORG_BOOKABLE = [
  "call",
  "mentorship",
  "class",
  "webinar",
  "product",
] as const;
export type OrgBookable = (typeof ORG_BOOKABLE)[number];

export const ORG_SORT_OPTIONS = ["best", "people", "az"] as const;
export type OrgSortOption = (typeof ORG_SORT_OPTIONS)[number];

export interface IOrganisationFilters {
  search: string;
  types: OrgDirectoryType[];
  book: OrgBookable | null;
  sort: OrgSortOption;
}

export const DEFAULT_ORGANISATION_FILTERS: IOrganisationFilters = {
  search: "",
  types: [],
  book: null,
  sort: "best",
};

const callPriceSchema = z.object({
  pricePaise: z.number(),
  durationInHours: z.number(),
});
/** The cheapest one-to-one call a visitor can book with a person. */
export type OrgCallPrice = z.infer<typeof callPriceSchema>;

const offerSchema = z.object({
  kind: z.enum(ORG_BOOKABLE),
  /** The organisation's own plans or products of this kind; 0 when only its people offer it. */
  count: z.number(),
});
export type OrgOffer = z.infer<typeof offerSchema>;

const rowPersonSchema = z.object({
  id: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  role: z.string(),
  call: callPriceSchema.nullable(),
});
export type OrgRowPerson = z.infer<typeof rowPersonSchema>;

const listItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  logo: z.string().nullable(),
  description: z.string().nullable(),
  directoryType: z.nativeEnum(OrgDirectoryType).nullable(),
  peopleCount: z.number(),
  people: z.array(rowPersonSchema),
  offers: z.array(offerSchema),
  callFromPaise: z.number().nullable(),
});
export type OrganisationListItem = z.infer<typeof listItemSchema>;

/** The body of `GET /api/organizations/public`. */
export const organisationsResponseSchema = z.object({
  data: z.array(listItemSchema),
  meta: z.object({
    /** Organisations matching the filters. */
    total: z.number(),
    page: z.number(),
    limit: z.number(),
    totalPages: z.number(),
    /** Every listed organisation, whatever the filters. */
    directoryTotal: z.number(),
    /** The types stored on listed organisations. */
    types: z.array(z.nativeEnum(OrgDirectoryType)),
  }),
});
export type OrganisationsResponse = z.infer<typeof organisationsResponseSchema>;

const plural = (count: number, one: string, many: string) =>
  `${count}\u00a0${count === 1 ? one : many}`;

/** What can be booked, in words. */
export function offerLabel({ kind, count }: OrgOffer): string {
  if (kind === "call") return "One-to-one calls";
  if (kind === "mentorship") return "Mentorship";
  if (kind === "class") {
    return count ? plural(count, "class", "classes") : "Classes";
  }
  if (kind === "webinar") {
    return count ? plural(count, "webinar", "webinars") : "Webinars";
  }
  return plural(count, "digital product", "digital products");
}
