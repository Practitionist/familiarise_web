/**
 * The staff/admin split lives in exactly one place — BACKOFFICE_PERMISSIONS —
 * and three consumers read it: the sidebar (visibility), the page guards, and
 * the API routes. These tests pin the policy so a surface can't quietly widen,
 * and pin the invariant that made the two dashboards drift in the first place:
 * a nav item must never appear for a role whose guard would then reject it.
 */

import { describe, expect, it } from "vitest";
import {
  BACKOFFICE_PERMISSIONS,
  hasBackofficePermission,
  type BackofficeSurface,
} from "@/lib/auth/backoffice-permissions";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

import { buildBackofficeNav } from "@/lib/dashboard/backoffice-nav";
import {
  resolveBackofficeCapability,
  type BackofficeTree,
} from "@/lib/backoffice/capability";
import { findMoneyTab } from "@/lib/backoffice/money-tabs";
import { opensPricingReferrals } from "@/lib/backoffice/pricing-referral-tabs";
import { opensSystemHealth } from "@/lib/backoffice/system-health-tabs";

// The tree's own role: an admin in the admin tree, staff in the staff tree.
const nav = (tree: BackofficeTree) =>
  buildBackofficeNav(
    resolveBackofficeCapability(tree === "admin" ? "ADMIN" : "STAFF", tree)!,
  );

const flatten = (groups: ReturnType<typeof buildBackofficeNav>) =>
  groups.flatMap((g) => g.items.map((i) => i.path));

describe("BACKOFFICE_PERMISSIONS", () => {
  it("grants STAFF read on the money surfaces they need for ticket context", () => {
    for (const surface of [
      "payments.read",
      "refunds.read",
      "disputes.read",
      "invoices.read",
      "subscriptions.read",
      "payouts.read",
    ] as BackofficeSurface[]) {
      expect(hasBackofficePermission("STAFF", surface)).toBe(true);
    }
  });

  it("never grants STAFF a money mutation", () => {
    for (const surface of [
      "payments.manage",
      "refunds.manage",
      "disputes.manage",
      "invoices.manage",
      "subscriptions.manage",
      "payouts.manage",
      "approvalPayments.manage",
      "tds.read",
    ] as BackofficeSurface[]) {
      expect(hasBackofficePermission("STAFF", surface)).toBe(false);
    }
  });

  it("keeps destructive user actions and platform control admin-only", () => {
    for (const surface of [
      "users.moderate",
      "organizations.manage",
      "announcements.manage",
      "systemJobs.manage",
      "maintenance.manage",
      // Leads, compliance, the newsletter list and send, the trial-price floor and discount codes.
      "leads.manage",
      "compliance.manage",
      "newsletter.manage",
      "newsletter.send",
      "trialPricing.manage",
      "discounts.manage",
    ] as BackofficeSurface[]) {
      expect(hasBackofficePermission("STAFF", surface)).toBe(false);
      expect(hasBackofficePermission("ADMIN", surface)).toBe(true);
    }
  });

  it("gives STAFF the whole support remit", () => {
    for (const surface of [
      "tickets.manage",
      "feedback.manage",
      "moderation.manage",
      "appointments.manage",
      "users.read",
      "users.verify",
    ] as BackofficeSurface[]) {
      expect(hasBackofficePermission("STAFF", surface)).toBe(true);
    }
  });

  it("grants ADMIN every surface", () => {
    for (const surface of Object.keys(
      BACKOFFICE_PERMISSIONS,
    ) as BackofficeSurface[]) {
      expect(hasBackofficePermission("ADMIN", surface)).toBe(true);
    }
  });
});

describe("buildBackofficeNav", () => {
  it("never shows a staff-tree item the STAFF role cannot reach", () => {
    // The exact class of bug the matrix exists to prevent: a visible tab whose
    // page guard 403s. Every rendered path must resolve to a granted surface.
    const forbidden = [
      "organizations",
      "compliance",
      "announcements",
      "maintenance",
      "leads",
      "newsletter",
      "home",
    ];
    const staffPaths = flatten(nav("staff"));
    for (const path of forbidden) {
      expect(staffPaths).not.toContain(path);
    }
  });

  it("gives the admin tree the full surface list", () => {
    const adminPaths = flatten(nav("admin"));
    for (const path of [
      "home",
      "support",
      "feedback",
      "moderation",
      "appointments",
      "recordings",
      "newsletter",
      "users",
      // Each money section is its own item at its /money/<key> URL.
      "money/payments",
      "money/refunds",
      "money/disputes",
      "money/payouts",
      "invoices",
      "verification",
      "compliance",
      "metrics",
      "organizations",
      "announcements",
      "maintenance",
    ]) {
      expect(adminPaths).toContain(path);
    }
  });

  it("groups the admin tree as Home, Queues, Customers, Money, Growth, Platform", () => {
    expect(nav("admin").map((g) => g.label)).toEqual([
      undefined,
      "Queues",
      "Customers",
      "Money",
      "Growth",
      "Platform",
    ]);
    expect(nav("admin")[0].items.map((i) => i.path)).toEqual(["home"]);
  });

  it("groups the staff tree the same way, without Home", () => {
    expect(nav("staff").map((g) => g.label)).toEqual([
      "Queues",
      "Customers",
      "Money",
      "Growth",
      "Platform",
    ]);
  });

  it("lists each admin group's items in order", () => {
    const groups = nav("admin");
    const paths = (label: string) =>
      groups.find((g) => g.label === label)?.items.map((i) => i.path);
    expect(paths("Queues")).toEqual([
      "support",
      "moderation",
      "verification",
      "blog-submissions",
      "compliance",
    ]);
    expect(paths("Customers")).toEqual([
      "users",
      "organizations",
      "appointments",
      "recordings",
    ]);
    expect(paths("Money")).toEqual([
      "money/payments",
      "money/refunds",
      "money/disputes",
      "money/payouts",
      "invoices",
      "referral-credits",
    ]);
    expect(paths("Growth")).toEqual([
      "announcements",
      "newsletter",
      "feedback",
    ]);
    expect(paths("Platform")).toEqual([
      "system-jobs",
      "maintenance",
      "video-config",
      "team",
      "metrics",
      "money/audit",
    ]);
    expect(
      groups.find((g) => g.label === "Platform")?.items.map((i) => i.name),
    ).toEqual([
      "System health",
      "Maintenance",
      "Video quality",
      "Team",
      "Metrics",
      "Audit log",
    ]);
  });

  it("has one System health item in place of Stuck work, System jobs, Reconcile and Incidents", () => {
    for (const tree of ["admin", "staff"] as const) {
      const paths = flatten(nav(tree));
      for (const gone of ["stuck-work", "money/reconcile", "money/incidents"]) {
        expect(paths).not.toContain(gone);
      }
    }
    // Job control is admin's; staff hold the Incidents tab, so the item is theirs too.
    expect(flatten(nav("admin"))).toContain("system-jobs");
    expect(flatten(nav("staff"))).toContain("system-jobs");
    for (const folder of ["stuck-work"]) {
      expect(
        existsSync(
          join(process.cwd(), "app/dashboard/(backoffice)/[tree]", folder),
        ),
      ).toBe(false);
    }
  });

  it("keeps the Audit log out of Money, last under Platform, at its /money URL", () => {
    for (const tree of ["admin", "staff"] as const) {
      const groups = nav(tree);
      const money = groups.find((g) => g.label === "Money");
      const platform = groups.find((g) => g.label === "Platform");
      expect(money?.items.map((i) => i.path)).not.toContain("money/audit");
      expect(platform?.items.at(-1)?.path).toBe("money/audit");
    }
  });

  it("counts 25 items for an admin and 18 for staff", () => {
    expect(flatten(nav("admin"))).toHaveLength(25);
    expect(flatten(nav("staff"))).toHaveLength(18);
  });

  it("lists System health first under Platform for staff, who are shown its Incidents tab", () => {
    for (const tree of ["admin", "staff"] as const) {
      const platform = nav(tree).find((g) => g.label === "Platform");
      expect(platform?.items[0]).toMatchObject({
        name: "System health",
        path: "system-jobs",
      });
    }
    // Maintenance and Video quality stay admin's.
    expect(flatten(nav("staff"))).not.toContain("maintenance");
    expect(flatten(nav("staff"))).not.toContain("video-config");
  });

  it("has no Leads item: the lead pipeline is a tab of Organizations", () => {
    for (const tree of ["admin", "staff"] as const) {
      expect(flatten(nav(tree))).not.toContain("leads");
    }
    expect(flatten(nav("admin"))).toContain("organizations");
    expect(
      existsSync(
        join(process.cwd(), "app/dashboard/(backoffice)/[tree]/leads"),
      ),
    ).toBe(false);
  });

  it("has no Collaborations item: an expert's collaborations are on their User 360 page", () => {
    for (const tree of ["admin", "staff"] as const) {
      expect(flatten(nav(tree))).not.toContain("collaborations");
    }
    expect(
      existsSync(
        join(process.cwd(), "app/dashboard/(backoffice)/[tree]/collaborations"),
      ),
    ).toBe(false);
  });

  it("has one Pricing & referrals item, last in Money, and no Platform fees item", () => {
    for (const tree of ["admin", "staff"] as const) {
      const money = nav(tree).find((g) => g.label === "Money");
      expect(money?.items.at(-1)).toMatchObject({
        name: "Pricing & referrals",
        path: "referral-credits",
      });
      expect(flatten(nav(tree))).not.toContain("platform-fees");
    }
    expect(
      existsSync(
        join(process.cwd(), "app/dashboard/(backoffice)/[tree]/platform-fees"),
      ),
    ).toBe(false);
  });

  it("has no Products item: reported products are a tab of Moderation", () => {
    for (const tree of ["admin", "staff"] as const) {
      expect(flatten(nav(tree))).not.toContain("products");
      expect(flatten(nav(tree))).toContain("moderation");
    }
  });

  it("shows Metrics under Platform in both trees", () => {
    for (const tree of ["admin", "staff"] as const) {
      const platform = nav(tree).find((g) => g.label === "Platform");
      expect(platform?.items.map((i) => i.path)).toContain("metrics");
      expect(flatten(nav(tree))).not.toContain("analytics");
    }
  });

  it("has no Settings item; the avatar menu opens the operator's settings", () => {
    for (const tree of ["admin", "staff"] as const) {
      expect(flatten(nav(tree))).not.toContain("settings");
    }
  });

  it("folds Org payouts, Earnings and Approvals into Payouts, and has no Support spend", () => {
    for (const tree of ["admin", "staff"] as const) {
      const paths = flatten(nav(tree));
      for (const gone of [
        "money/org-payouts",
        "money/earnings",
        "money/approvals",
        "money/support-spend",
      ]) {
        expect(paths).not.toContain(gone);
        expect(findMoneyTab(gone.slice("money/".length))).toBeUndefined();
      }
      expect(paths).toContain("money/payouts");
    }
  });

  it("has one Invoices & tax item in both trees and no TDS item", () => {
    for (const tree of ["admin", "staff"] as const) {
      const items = nav(tree).flatMap((g) => g.items);
      expect(items.find((i) => i.path === "invoices")?.name).toBe(
        "Invoices & tax",
      );
      expect(items.map((i) => i.path)).not.toContain("tds");
      expect(items.map((i) => i.name)).not.toContain("TDS");
    }
    expect(
      existsSync(join(process.cwd(), "app/dashboard/(backoffice)/[tree]/tds")),
    ).toBe(false);
  });

  it("is the final sidebar: every group's items by name, at most 25 for an admin", () => {
    const named = (tree: BackofficeTree) =>
      nav(tree).map((g) => [g.label ?? "", g.items.map((i) => i.name)]);
    expect(named("admin")).toEqual([
      ["", ["Home"]],
      [
        "Queues",
        [
          "Support inbox",
          "Moderation",
          "Verification",
          "Blog submissions",
          "Compliance",
        ],
      ],
      ["Customers", ["Users", "Organizations", "Appointments", "Recordings"]],
      [
        "Money",
        [
          "Payments",
          "Refunds",
          "Disputes",
          "Payouts",
          "Invoices & tax",
          "Pricing & referrals",
        ],
      ],
      ["Growth", ["Announcements", "Newsletter", "Feedback"]],
      [
        "Platform",
        [
          "System health",
          "Maintenance",
          "Video quality",
          "Team",
          "Metrics",
          "Audit log",
        ],
      ],
    ]);
    expect(flatten(nav("admin")).length).toBeLessThanOrEqual(25);
    expect(named("staff")).toEqual([
      [
        "Queues",
        ["Support inbox", "Moderation", "Verification", "Blog submissions"],
      ],
      ["Customers", ["Users", "Appointments", "Recordings"]],
      [
        "Money",
        [
          "Payments",
          "Refunds",
          "Disputes",
          "Payouts",
          "Invoices & tax",
          "Pricing & referrals",
        ],
      ],
      ["Growth", ["Feedback"]],
      ["Platform", ["System health", "Team", "Metrics", "Audit log"]],
    ]);
  });

  it("lists no path or name twice in a tree", () => {
    for (const tree of ["admin", "staff"] as const) {
      const items = nav(tree).flatMap((g) => g.items);
      const paths = items.map((i) => i.path);
      const names = items.map((i) => i.name);
      expect(new Set(paths).size).toBe(paths.length);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it("emits no empty groups", () => {
    for (const tree of ["admin", "staff"] as const) {
      for (const group of nav(tree)) {
        expect(group.items.length).toBeGreaterThan(0);
      }
    }
  });

  it("shows an admin in the staff tree exactly the staff console", () => {
    const adminAsStaff = buildBackofficeNav(
      resolveBackofficeCapability("ADMIN", "staff")!,
    );
    expect(flatten(adminAsStaff)).toEqual(flatten(nav("staff")));
  });

  it("gives the staff tree strictly fewer items than the admin tree", () => {
    const staff = flatten(nav("staff"));
    const admin = flatten(nav("admin"));
    expect(staff.length).toBeLessThan(admin.length);
  });

  /**
   * The page behind an item gates itself on a surface. An item must never show
   * for a role that gate would turn away, and its page folder must exist.
   */
  describe.each(["admin", "staff"] as const)("%s items open", (tree) => {
    const TREE_DIR = join(process.cwd(), "app/dashboard/(backoffice)/[tree]");
    const role = tree === "admin" ? "ADMIN" : "STAFF";
    const pageSource = (path: string): string | undefined => {
      const file = [
        join(TREE_DIR, path, "page.tsx"),
        join(TREE_DIR, path, "(index)", "page.tsx"),
      ].find((candidate) => existsSync(candidate));
      return file ? readFileSync(file, "utf8") : undefined;
    };
    const pageSurface = (path: string): string | undefined => {
      const moneyKey = path.startsWith("money/") ? path.slice(6) : null;
      if (moneyKey) {
        return existsSync(join(TREE_DIR, "money/[tab]/page.tsx"))
          ? findMoneyTab(moneyKey)?.surface
          : undefined;
      }
      return /requireBackofficePage\(\s*"([^"]+)"/.exec(
        pageSource(path) ?? "",
      )?.[1];
    };
    // A page of tabs gates on its own function instead of one surface.
    const GATED_PAGES: Record<
      string,
      {
        gate: string;
        admits: (holds: (s: BackofficeSurface) => boolean) => boolean;
      }
    > = {
      "referral-credits": {
        gate: "opensPricingReferrals",
        admits: opensPricingReferrals,
      },
      "system-jobs": {
        gate: "opensSystemHealth",
        admits: opensSystemHealth,
      },
    };

    /** Whether the page's own gate lets the role in; undefined when the page names no gate. */
    const pageAdmits = (path: string): boolean | undefined => {
      const gated = GATED_PAGES[path];
      if (gated) {
        const guarded = new RegExp(
          `requireBackofficePage\\(\\s*${gated.gate}\\b`,
        ).test(pageSource(path) ?? "");
        return guarded
          ? gated.admits((surface) => hasBackofficePermission(role, surface))
          : undefined;
      }
      const surface = pageSurface(path);
      return surface === undefined
        ? undefined
        : hasBackofficePermission(role, surface as BackofficeSurface);
    };

    it.each(flatten(nav(tree)).map((path) => [path] as const))(
      "%s has a page the role's own gate lets in",
      (path) => {
        expect(pageAdmits(path)).toBe(true);
      },
    );
  });
});
