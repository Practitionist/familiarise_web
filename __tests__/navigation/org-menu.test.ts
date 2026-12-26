/**
 * @vitest-environment node
 */

/**
 * The organisation menu's words, grouping and order for every role and for what
 * the organisation does, plus the pages that are tabs rather than entries.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { OrgRole, Persona } from "@prisma/client";

import {
  buildOrganizationNav,
  ORGANIZATION_PAGE_LABELS,
} from "@/lib/dashboard/nav/organization";
import { buildFindIndex, filterFind } from "@/lib/dashboard/nav/find-index";

const VIEWERS = {
  owner: { role: "OWNER", persona: null, expertProfileId: null },
  maintainer: { role: "MAINTAINER", persona: null, expertProfileId: null },
  finance: { role: "BILLING_ADMIN", persona: null, expertProfileId: null },
  manager: { role: "MANAGER", persona: null, expertProfileId: null },
  support: { role: "SUPPORT", persona: null, expertProfileId: null },
  learner: { role: "MEMBER", persona: "LEARNER", expertProfileId: null },
  expert: { role: "MEMBER", persona: "EXPERT", expertProfileId: "cp-1" },
} satisfies Record<
  string,
  { role: OrgRole; persona: Persona | null; expertProfileId: string | null }
>;

const DOES = {
  pays: { canSponsor: true, canHost: false },
  hosts: { canSponsor: false, canHost: true },
  both: { canSponsor: true, canHost: true },
  neither: { canSponsor: false, canHost: false },
};

/** "Group: entry, entry" per group, in order; the unlabelled group is "-". */
function menu(
  viewer: keyof typeof VIEWERS,
  does: keyof typeof DOES,
  suspended = false,
): string[] {
  const nav = buildOrganizationNav({
    orgId: "o",
    ...VIEWERS[viewer],
    ...DOES[does],
    suspended,
  });
  return nav.groups.map(
    (g) => `${g.label ?? "-"}: ${g.items.map((i) => i.name).join(", ")}`,
  );
}

const OWN = "-: Overview, Appointments, Messages, Library";
const PEOPLE = "People: Members";
const HELP = "-: Help & support";
const PAYING = "Paying for members: Programs, Contracts, Billing";
const HOSTING = "Hosting experts: Offerings, Payouts";
const RECORDS = "Records: Reports, Activity log";
const operator = (...middle: string[]) => [OWN, PEOPLE, ...middle, HELP];

const EXPECTED: Record<
  keyof typeof VIEWERS,
  Record<keyof typeof DOES, string[]>
> = {
  owner: {
    pays: operator(PAYING, RECORDS),
    hosts: operator(HOSTING, RECORDS),
    both: operator(PAYING, HOSTING, RECORDS),
    neither: operator(RECORDS),
  },
  maintainer: {
    pays: operator(PAYING, RECORDS),
    hosts: operator(HOSTING, RECORDS),
    both: operator(PAYING, HOSTING, RECORDS),
    neither: operator(RECORDS),
  },
  finance: {
    pays: operator(PAYING, "Records: Activity log"),
    hosts: operator("Hosting experts: Payouts", "Records: Activity log"),
    both: operator(PAYING, "Hosting experts: Payouts", "Records: Activity log"),
    neither: operator("Records: Activity log"),
  },
  manager: {
    pays: operator("Paying for members: Programs, Billing", RECORDS),
    hosts: operator("Hosting experts: Offerings", RECORDS),
    both: operator(
      "Paying for members: Programs, Billing",
      "Hosting experts: Offerings",
      RECORDS,
    ),
    neither: operator(RECORDS),
  },
  support: {
    pays: operator(RECORDS),
    hosts: operator(RECORDS),
    both: operator(RECORDS),
    neither: operator(RECORDS),
  },
  learner: {
    pays: [
      "-: Overview, My program, Appointments, Messages, Library",
      PEOPLE,
      HELP,
    ],
    hosts: operator(),
    both: [
      "-: Overview, My program, Appointments, Messages, Library",
      PEOPLE,
      HELP,
    ],
    neither: operator(),
  },
  expert: {
    pays: operator(),
    hosts: [
      "-: Overview, My pay, Appointments, Booking requests, Co-hosting, Messages, Library",
      PEOPLE,
      HELP,
    ],
    both: [
      "-: Overview, My pay, Appointments, Booking requests, Co-hosting, Messages, Library",
      PEOPLE,
      HELP,
    ],
    neither: operator(),
  },
};

const VIEWER_KEYS = Object.keys(VIEWERS) as (keyof typeof VIEWERS)[];
const DOES_KEYS = Object.keys(DOES) as (keyof typeof DOES)[];

describe("the organisation menu", () => {
  it.each(VIEWER_KEYS.flatMap((v) => DOES_KEYS.map((d) => [v, d] as const)))(
    "%s, organisation %s",
    (viewer, does) => {
      expect(menu(viewer, does)).toEqual(EXPECTED[viewer][does]);
    },
  );

  it.each(VIEWER_KEYS)("%s, suspended", (viewer) => {
    expect(menu(viewer, "both", true)).toEqual([
      "-: Overview, Appointments, Library",
    ]);
  });

  it("names the moved tabs and finds their pages by either name", () => {
    expect(ORGANIZATION_PAGE_LABELS).toMatchObject({
      cohosts: "Co-hosts",
      consent: "Data permissions",
      audit: "Activity log",
      catalog: "Offerings",
    });
    for (const page of ["audit/consent", "catalog/cohosts"]) {
      expect(
        existsSync(
          path.join(
            process.cwd(),
            "app/dashboard/organization/[orgId]",
            page,
            "page.tsx",
          ),
        ),
      ).toBe(true);
    }
    const nav = buildOrganizationNav({
      orgId: "o",
      ...VIEWERS.owner,
      ...DOES.both,
    });
    const index = buildFindIndex({ nav });
    const found = (words: string) => filterFind(index, words)[0]?.label;
    expect(found("consent")).toBe("Activity log");
    expect(found("data permissions")).toBe("Activity log");
    expect(found("co-hosts")).toBe("Offerings");
  });
});
