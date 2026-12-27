/**
 * Find lists exactly the sidebar plus the settings sections the
 * viewer can open, never a page the rail would hide; synonyms match, but a
 * label match ranks first.
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/auth-client", () => ({ useSession: vi.fn() }));

import { resolveBackofficeCapability } from "@/lib/backoffice/capability";
import { accountSettingsLinks } from "@/components/dashboard/DashboardShellParts";
import { buildWorkspaceNav } from "@/lib/dashboard/nav/workspace";
import { buildBackofficeDashboardNav } from "@/lib/dashboard/nav/backoffice";
import { buildExpertNav } from "@/lib/dashboard/nav/expert";
import { buildLearnerNav } from "@/lib/dashboard/nav/learner";
import { buildFindIndex, filterFind } from "@/lib/dashboard/nav/find-index";
import { buildOrganizationNav } from "@/lib/dashboard/nav/organization";
import { flattenNav } from "@/lib/dashboard/nav/types";
import { orgSettingsGroups } from "@/lib/dashboard/org-settings-sections";

describe("Find index", () => {
  it("a BILLING_ADMIN's index is the rail plus their settings sections", () => {
    const nav = buildOrganizationNav({
      orgId: "org-1",
      role: "BILLING_ADMIN",
      canSponsor: true,
      canHost: true,
      persona: null,
      expertProfileId: null,
    });
    const settings = orgSettingsGroups("org-1", "BILLING_ADMIN");
    const index = buildFindIndex({ nav, settings });
    expect(new Set(index.map((e) => e.href))).toEqual(
      new Set([
        ...flattenNav(nav).map((i) => `${nav.basePath}/${i.path}`),
        ...settings.flatMap((g) => g.sections.map((s) => s.href)),
      ]),
    );
    expect(index.map((e) => e.href)).not.toContain(
      "/dashboard/organization/org-1/settings/general",
    );
    expect(filterFind(index, "invoice").map((e) => e.label)).toContain(
      "Billing",
    );
  });

  it('an ADMIN\'s "invoice" ranks Invoices above its synonym pages', () => {
    const nav = buildBackofficeDashboardNav(
      resolveBackofficeCapability("ADMIN", "admin")!,
    );
    const results = filterFind(buildFindIndex({ nav }), "invoice");
    expect(results[0].href).toBe(`${nav.basePath}/invoices`);
    expect(results.map((e) => e.label)).toContain("Payments");
  });

  it('an operator\'s "products" finds Moderation, where reported products are a tab', () => {
    for (const [role, tree] of [
      ["ADMIN", "admin"],
      ["STAFF", "staff"],
    ] as const) {
      const nav = buildBackofficeDashboardNav(
        resolveBackofficeCapability(role, tree)!,
      );
      const index = buildFindIndex({ nav });
      expect(index.map((e) => e.href)).not.toContain(
        `${nav.basePath}/products`,
      );
      expect(filterFind(index, "products").map((e) => e.href)).toContain(
        `${nav.basePath}/moderation`,
      );
      expect(filterFind(index, "takedown")[0].href).toBe(
        `${nav.basePath}/moderation`,
      );
    }
  });

  it("an operator's Find still reaches Settings through the avatar menu's link", () => {
    const nav = buildBackofficeDashboardNav(
      resolveBackofficeCapability("ADMIN", "admin")!,
    );
    const settingsHref = `${nav.basePath}/settings`;
    expect(buildFindIndex({ nav }).map((e) => e.href)).not.toContain(
      settingsHref,
    );
    const account = accountSettingsLinks({
      name: null,
      image: null,
      roleLabel: "Admin",
      settingsHref,
    });
    const hits = filterFind(buildFindIndex({ nav, account }), "settings");
    // The exact word comes first; "Site settings" also holds it.
    expect(hits[0]).toMatchObject({ href: settingsHref, group: "Account" });
  });

  it("an operator's Find lists the activity log and System health under Running the site", () => {
    const nav = buildBackofficeDashboardNav(
      resolveBackofficeCapability("ADMIN", "admin")!,
    );
    const index = buildFindIndex({ nav });
    const groupOf = (path: string) =>
      index.find((e) => e.href === `${nav.basePath}/${path}`)?.group;
    expect(groupOf("money/audit")).toBe("Running the site");
    expect(groupOf("system-jobs")).toBe("Running the site");
    expect(groupOf("money/incidents")).toBeUndefined();
    expect(groupOf("money/payments")).toBe("Money");
    expect(groupOf("feedback")).toBe("Reaching people");
    expect(groupOf("compliance")).toBe("Waiting for an answer");
  });

  it.each(["stuck", "jobs", "reconcile", "incidents", "backlog"])(
    "an operator who types %s finds System health first",
    (word) => {
      const nav = buildBackofficeDashboardNav(
        resolveBackofficeCapability("ADMIN", "admin")!,
      );
      const [first] = filterFind(buildFindIndex({ nav }), word);
      expect(first).toMatchObject({
        label: "System health",
        href: "/dashboard/admin/system-jobs",
      });
    },
  );

  it("staff who type incidents or outage find Outages, and its job words find nothing", () => {
    const nav = buildBackofficeDashboardNav(
      resolveBackofficeCapability("STAFF", "staff")!,
    );
    const index = buildFindIndex({ nav });
    for (const word of ["incidents", "outage", "outages"]) {
      expect(filterFind(index, word)[0]).toMatchObject({
        label: "Outages",
        href: "/dashboard/staff/system-jobs",
        group: "Running the site",
      });
    }
    // The job tabs are not theirs, so the words for them lead nowhere.
    for (const word of ["stuck", "jobs", "reconcile", "backlog"]) {
      expect(filterFind(index, word).map((e) => e.label)).not.toContain(
        "Outages",
      );
    }
  });

  it.each(["tds", "gst", "invoices", "tax"])(
    "an operator who types %s finds Invoices and tax",
    (word) => {
      const nav = buildBackofficeDashboardNav(
        resolveBackofficeCapability("ADMIN", "admin")!,
      );
      expect(filterFind(buildFindIndex({ nav }), word)).toContainEqual(
        expect.objectContaining({
          label: "Invoices and tax",
          href: "/dashboard/admin/invoices",
        }),
      );
    },
  );

  it("lists the account menu's My library once, and the workspace settings once", () => {
    const nav = buildWorkspaceNav("ow-1");
    const settingsHref = "/dashboard/org-workspace/ow-1/settings";
    const account = accountSettingsLinks({
      name: null,
      image: null,
      roleLabel: "",
      settingsHref,
      orgSettings: { label: "Workspace settings", href: settingsHref },
    });
    const index = buildFindIndex({ nav, account: [...account, ...account] });
    const library = index.filter((e) => e.href === "/dashboard/go/library");
    expect(library).toEqual([
      expect.objectContaining({ label: "My library", group: "Account" }),
    ]);
    expect(index.filter((e) => e.href === settingsHref)).toHaveLength(1);
    expect(filterFind(index, "purchases").map((e) => e.label)).toEqual([
      "My library",
    ]);
  });

  it("a learner finds the Library by its Digital products tab", () => {
    const index = buildFindIndex({ nav: buildLearnerNav("ce-1") });
    for (const q of ["digital products", "products", "purchases"]) {
      expect(filterFind(index, q).map((e) => e.href)).toContain(
        "/dashboard/learner/ce-1/library",
      );
    }
  });

  it("a learner's Library is listed once, and ebooks find it", () => {
    const nav = buildLearnerNav("ce-1");
    const account = accountSettingsLinks({
      name: null,
      image: null,
      roleLabel: "",
      settingsHref: "/dashboard/learner/ce-1/settings",
    });
    const index = buildFindIndex({ nav, account });
    const hits = (q: string) => filterFind(index, q).map((e) => e.href);
    expect(hits("library")).toEqual(["/dashboard/learner/ce-1/library"]);
    expect(hits("ebooks")).toEqual(["/dashboard/learner/ce-1/library"]);
  });

  it("a learner's credits find Billing, where the credit history lives", () => {
    const index = buildFindIndex({ nav: buildLearnerNav("ce-1") });
    const hits = filterFind(index, "credits").map((e) => e.href);
    expect(hits).toContain("/dashboard/learner/ce-1/payments");
    expect(hits).toContain("/dashboard/learner/ce-1/referrals");
  });

  it("the old words still find the renamed pages", () => {
    const nav = buildOrganizationNav({
      orgId: "org-1",
      role: "OWNER",
      canSponsor: true,
      canHost: true,
      persona: null,
      expertProfileId: null,
    });
    const index = buildFindIndex({ nav });
    expect(filterFind(index, "recordings").map((e) => e.label)).toContain(
      "Library",
    );
    expect(filterFind(index, "support requests").map((e) => e.label)).toContain(
      "Help & support",
    );
  });

  it("synonyms are scoped per tree: org programs and library shed the expert words", () => {
    const org = buildFindIndex({
      nav: buildOrganizationNav({
        orgId: "org-1",
        role: "OWNER",
        canSponsor: true,
        canHost: true,
        persona: null,
        expertProfileId: null,
      }),
    });
    const orgHits = (q: string) => filterFind(org, q).map((e) => e.href);
    const orgBase = "/dashboard/organization/org-1";
    expect(orgHits("sponsorship")).toContain(`${orgBase}/programs`);
    expect(orgHits("webinar")).not.toContain(`${orgBase}/programs`);
    expect(orgHits("classes")).not.toContain(`${orgBase}/programs`);
    expect(orgHits("ebooks")).not.toContain(`${orgBase}/library`);
    expect(orgHits("templates")).not.toContain(`${orgBase}/library`);
    expect(orgHits("products")).not.toContain(`${orgBase}/library`);
    expect(orgHits("recordings")).toContain(`${orgBase}/library`);

    const expert = buildFindIndex({ nav: buildExpertNav("cp-1") });
    const hits = (q: string) => filterFind(expert, q).map((e) => e.href);
    const base = "/dashboard/expert/cp-1";
    expect(hits("webinar")).toContain(`${base}/sell/programs`);
    expect(hits("ebooks")).toContain(`${base}/products`);
    expect(hits("replays")).not.toContain(`${base}/products`);
    expect(hits("referrals")).toEqual([`${base}/referrals`]);
    expect(hits("ratings")).toEqual([`${base}/reviews`]);
    const groupOf = (q: string) => filterFind(expert, q).map((e) => e.group);
    expect(groupOf("referrals")).toEqual(["Money"]);
    expect(groupOf("ratings")).toEqual(["Reputation"]);
  });

  it("an expert's session files are in Studio, and My purchases holds bought products only", () => {
    const expert = buildFindIndex({ nav: buildExpertNav("cp-1") });
    const hits = (q: string) => filterFind(expert, q).map((e) => e.href);
    const base = "/dashboard/expert/cp-1";
    expect(hits("recordings")).toEqual([`${base}/recordings`]);
    expect(hits("documents")).toEqual([`${base}/documents`]);
    expect(hits("purchases")).toEqual([`${base}/library`]);
    expect(hits("library")).toContain(`${base}/library`);
    expect(hits("studio")[0]).toBe(`${base}/studio`);
  });
});
