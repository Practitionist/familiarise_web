/**
 * The org nav's visible item set and phone tabs for every input the builder
 * accepts. Regrouping must leave this snapshot untouched.
 */
import { expect, it } from "vitest";
import type { OrgRole, Persona } from "@prisma/client";

import { buildOrganizationNav } from "@/lib/dashboard/nav/organization";
import { flattenNav } from "@/lib/dashboard/nav/types";

/** Each grant, labelled as the snapshot named it before the persona split. */
const GRANTS: { label: string; role: OrgRole; persona: Persona | null }[] = [
  { label: "OWNER", role: "OWNER", persona: null },
  { label: "MAINTAINER", role: "MAINTAINER", persona: null },
  { label: "BILLING_ADMIN", role: "BILLING_ADMIN", persona: null },
  { label: "MANAGER", role: "MANAGER", persona: null },
  { label: "EXPERT", role: "MEMBER", persona: "EXPERT" },
  { label: "LEARNER", role: "MEMBER", persona: "LEARNER" },
  { label: "SUPPORT", role: "SUPPORT", persona: null },
];
const FLAGS = [false, true] as const;

const combos = GRANTS.flatMap(({ label, role, persona }) =>
  FLAGS.flatMap((canSponsor) =>
    FLAGS.flatMap((canHost) =>
      FLAGS.flatMap((suspended) =>
        FLAGS.map((delivers) => ({
          label,
          role,
          persona,
          canSponsor,
          canHost,
          suspended,
          expertProfileId: delivers ? "cp-1" : null,
        })),
      ),
    ),
  ),
);

const key = (c: (typeof combos)[number]) =>
  [
    c.label,
    c.canSponsor ? "sponsor" : "-",
    c.canHost ? "host" : "-",
    c.suspended ? "suspended" : "active",
    c.expertProfileId ? "delivers" : "-",
  ].join(" · ");

it("every role × capability × suspension × profile keeps its item set", () => {
  const visible: Record<string, { paths: string[]; mobileTabs: string[] }> = {};
  for (const c of combos) {
    const { label: _label, ...input } = c;
    const nav = buildOrganizationNav({ orgId: "org-1", ...input });
    const paths = flattenNav(nav).map((i) => i.path);
    // Offerings holds co-hosts as a tab, so its viewers have no second entry.
    expect(paths.includes("catalog") && paths.includes("collaborations")).toBe(
      false,
    );
    visible[key(c)] = { paths: [...paths].sort(), mobileTabs: nav.mobileTabs };
  }
  expect(Object.keys(visible)).toHaveLength(112);
  expect(visible).toMatchSnapshot();
});
