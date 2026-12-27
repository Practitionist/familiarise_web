/**
 * The rules of the public organisation pages: what counts as bookable, the one
 * price both pages show, and how the list is filtered, ordered and paged.
 */
import { describe, expect, it } from "vitest";

import {
  arrangeDirectory,
  cheapestCall,
  toDirectoryEntry,
  type DirectoryRow,
} from "@/lib/explore/organisation-directory";
import { toOrgPage, type OrgPageRow } from "@/lib/explore/organisation-page";
import { DEFAULT_ORGANISATION_FILTERS } from "@/lib/explore/organisation-types";

const CALLS = [
  { title: "Long call", pricePaise: 150_000, durationInHours: 1 },
  { title: "Short call", pricePaise: 60_000, durationInHours: 0.5 },
];

type Expert = NonNullable<
  DirectoryRow["orgMemberships"][number]["expertProfile"]
>;

const expert = (id: string, extra: Partial<Expert> = {}): Expert => ({
  id,
  user: { name: `Person ${id}` },
  domain: { name: "Design" },
  consultationPlans: [],
  mentorshipPlans: [],
  classPlans: [],
  webinarPlans: [],
  ...extra,
});

const row = (
  name: string,
  extra: Partial<DirectoryRow> = {},
): DirectoryRow => ({
  id: name,
  name,
  slug: name.toLowerCase(),
  brandingProfile: null,
  orgMemberships: [],
  consultationPlans: [],
  mentorshipPlans: [],
  classPlans: [],
  webinarPlans: [],
  digitalProducts: [],
  ...extra,
});

const withCall = (name: string, extra: Partial<DirectoryRow> = {}) =>
  row(name, {
    orgMemberships: [
      { expertProfile: expert(`${name}-1`, { consultationPlans: CALLS }) },
    ],
    ...extra,
  });

const arrange = (
  rows: DirectoryRow[],
  filters: Partial<typeof DEFAULT_ORGANISATION_FILTERS> = {},
  page = 1,
) =>
  arrangeDirectory(
    rows.map(toDirectoryEntry),
    { ...DEFAULT_ORGANISATION_FILTERS, ...filters },
    page,
    8,
  );

describe("the price rule", () => {
  it("is the cheapest bookable call, whatever order the plans arrive in", () => {
    expect(cheapestCall(CALLS)).toEqual({
      pricePaise: 60_000,
      durationInHours: 0.5,
    });
    expect(cheapestCall([])).toBeNull();
  });

  it("gives the list and the organisation's page the same figure", () => {
    const listed = toDirectoryEntry(withCall("Acme"));
    const page = toOrgPage({
      id: "o",
      name: "Acme",
      canSponsor: false,
      brandingProfile: null,
      orgMemberships: [
        {
          expertProfile: {
            ...expert("Acme-1", { consultationPlans: CALLS }),
            headline: null,
            experience: null,
            publishedRating: null,
            ratedReviewerCount: 0,
            user: {
              name: "Person",
              image: null,
              profileDisplayImage: null,
              workExperiences: [],
            },
          },
        },
      ],
      consultationPlans: [],
      mentorshipPlans: [],
      classPlans: [],
      webinarPlans: [],
      _count: { digitalProducts: 0 },
    } satisfies OrgPageRow);
    expect(page.people[0].call).toEqual(listed.people[0].call);
    expect(page.callFromPaise).toBe(60_000);
  });
});

describe("the list", () => {
  it("leaves out an organisation with nothing to book", () => {
    const result = arrange([
      row("Empty"),
      row("Faces only", {
        orgMemberships: [{ expertProfile: expert("e1") }],
      }),
      row("Products", { digitalProducts: [{ title: "Guide" }] }),
      withCall("Calls"),
    ]);
    expect(result.entries.map((e) => e.name)).toEqual(["Calls", "Products"]);
    expect(result.directoryTotal).toBe(2);
  });

  it("reaches every organisation past the first 24", () => {
    const rows = Array.from({ length: 30 }, (_, i) =>
      withCall(`Org ${String(i).padStart(2, "0")}`),
    );
    const pages = [1, 2, 3, 4].flatMap((page) =>
      arrange(rows, {}, page).entries.map((e) => e.name),
    );
    expect(new Set(pages).size).toBe(30);
    expect(arrange(rows).totalPages).toBe(4);
  });

  it("searches people, topics and plan titles", () => {
    const rows = [
      withCall("Alpha"),
      row("Beta", { classPlans: [{ title: "Placement season" }] }),
    ];
    const names = (search: string) =>
      arrange(rows, { search }).entries.map((e) => e.name);
    expect(names("person alpha-1")).toEqual(["Alpha"]);
    expect(names("design")).toEqual(["Alpha"]);
    expect(names("placement")).toEqual(["Beta"]);
  });

  it("orders by ways to book, then people, then name", () => {
    const result = arrange([
      withCall("Zed", { classPlans: [{ title: "A class" }] }),
      withCall("Alpha"),
    ]);
    expect(result.entries.map((e) => e.name)).toEqual(["Zed", "Alpha"]);
  });

  it("offers only the types that are stored", () => {
    const typed = withCall("Typed", {
      brandingProfile: {
        logo: null,
        description: null,
        industry: null,
        directoryType: "LEARNING_INSTITUTION",
      },
    });
    expect(arrange([typed, withCall("Untyped")]).types).toEqual([
      "LEARNING_INSTITUTION",
    ]);
  });
});
