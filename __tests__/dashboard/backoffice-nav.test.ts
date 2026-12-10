/**
 * The staff/admin split lives in exactly one place — BACKOFFICE_PERMISSIONS —
 * and three consumers read it: the sidebar (visibility), the page guards, and
 * the API routes. These tests pin the policy so a surface can't quietly widen,
 * and pin the invariant that made the two dashboards drift in the first place:
 * a nav item must never appear for a role whose guard would then reject it.
 */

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

// The tree's own role: an admin in the admin tree, staff in the staff tree.
const nav = (tree: BackofficeTree, options = {}) =>
  buildBackofficeNav(
    resolveBackofficeCapability(tree === "admin" ? "ADMIN" : "STAFF", tree)!,
    options,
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
      // Leads, compliance, the newsletter list and send, and the trial-price floor.
      "leads.manage",
      "compliance.manage",
      "newsletter.manage",
      "newsletter.send",
      "trialPricing.manage",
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
      "money/earnings",
      "tds",
      "organizations",
      "compliance",
      "announcements",
      "system-jobs",
      "maintenance",
      "leads",
      "newsletter",
      "home",
    ];
    const staffPaths = flatten(nav("staff", { showTds: true }));
    for (const path of forbidden) {
      expect(staffPaths).not.toContain(path);
    }
  });

  it("gives the admin tree the full surface list", () => {
    const adminPaths = flatten(nav("admin", { showTds: true }));
    for (const path of [
      "home",
      "support",
      "feedback",
      "moderation",
      "appointments",
      "recordings",
      "newsletter",
      "leads",
      "users",
      // Each money section is its own item at its /money/<key> URL.
      "money/payments",
      "money/refunds",
      "money/disputes",
      "money/payouts",
      "money/earnings",
      "invoices",
      "subscriptions",
      "tds",
      "verification",
      "compliance",
      "metrics",
      "organizations",
      "announcements",
      "system-jobs",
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
    const groups = nav("admin", { showTds: true, showApprovals: true });
    const paths = (label: string) =>
      groups.find((g) => g.label === label)?.items.map((i) => i.path);
    expect(paths("Queues")).toEqual([
      "support",
      "moderation",
      "verification",
      "compliance",
    ]);
    expect(paths("Customers")).toEqual([
      "users",
      "organizations",
      "leads",
      "appointments",
      "recordings",
      "collaborations",
    ]);
    expect(paths("Money")).toEqual([
      "money/payments",
      "money/refunds",
      "money/disputes",
      "money/payouts",
      "money/org-payouts",
      "money/earnings",
      "money/approvals",
      "money/support-spend",
      "invoices",
      "subscriptions",
      "referral-credits",
      "platform-fees",
      "tds",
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
      const paths = flatten(nav(tree, { showTds: true, showApprovals: true }));
      for (const gone of ["stuck-work", "money/reconcile", "money/incidents"]) {
        expect(paths).not.toContain(gone);
      }
    }
    // Job control is admin's, so the page and its tabs are too.
    expect(flatten(nav("admin"))).toContain("system-jobs");
    expect(flatten(nav("staff"))).not.toContain("system-jobs");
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

  it("counts 33 items for an admin and 20 for staff with every conditional item shown", () => {
    const options = { showTds: true, showApprovals: true };
    expect(flatten(nav("admin", options))).toHaveLength(33);
    expect(flatten(nav("staff", options))).toHaveLength(20);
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
      expect(flatten(nav(tree, { showTds: true }))).not.toContain("settings");
    }
  });

  it("shows Approvals only while it has a use", () => {
    expect(flatten(nav("admin"))).not.toContain("money/approvals");
    expect(flatten(nav("admin", { showApprovals: false }))).not.toContain(
      "money/approvals",
    );
    expect(flatten(nav("admin", { showApprovals: true }))).toContain(
      "money/approvals",
    );
    // The option never widens the matrix: approving is admin's.
    expect(flatten(nav("staff", { showApprovals: true }))).not.toContain(
      "money/approvals",
    );
  });

  it("honours the TDS feature flag on the admin tree", () => {
    expect(flatten(nav("admin", { showTds: false }))).not.toContain("tds");
    expect(flatten(nav("admin", { showTds: true }))).toContain("tds");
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
      { showTds: true },
    );
    expect(flatten(adminAsStaff)).toEqual(
      flatten(nav("staff", { showTds: true })),
    );
  });

  it("gives the staff tree strictly fewer items than the admin tree", () => {
    const staff = flatten(nav("staff", { showTds: true }));
    const admin = flatten(nav("admin", { showTds: true }));
    expect(staff.length).toBeLessThan(admin.length);
  });

  /**
   * The page behind an item gates itself on a surface. An item must never show
   * for a role that gate would turn away, and its page folder must exist.
   */
  describe.each(["admin", "staff"] as const)("%s items open", (tree) => {
    const TREE_DIR = join(process.cwd(), "app/dashboard/(backoffice)/[tree]");
    const role = tree === "admin" ? "ADMIN" : "STAFF";
    const pageSurface = (path: string): string | undefined => {
      const moneyKey = path.startsWith("money/") ? path.slice(6) : null;
      if (moneyKey) {
        return existsSync(join(TREE_DIR, "money/[tab]/page.tsx"))
          ? findMoneyTab(moneyKey)?.surface
          : undefined;
      }
      const file = [
        join(TREE_DIR, path, "page.tsx"),
        join(TREE_DIR, path, "(index)", "page.tsx"),
      ].find((candidate) => existsSync(candidate));
      if (!file) return undefined;
      return /requireBackofficePage\(\s*"([^"]+)"/.exec(
        readFileSync(file, "utf8"),
      )?.[1];
    };

    it.each(
      flatten(nav(tree, { showTds: true, showApprovals: true })).map(
        (path) => [path] as const,
      ),
    )("%s has a page the role's own gate lets in", (path) => {
      const surface = pageSurface(path);
      expect(surface).toBeDefined();
      expect(hasBackofficePermission(role, surface as BackofficeSurface)).toBe(
        true,
      );
    });
  });
});
