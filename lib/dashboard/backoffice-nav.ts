import type { LucideIcon } from "lucide-react";
import {
  Activity,
  BadgeCheck,
  Banknote,
  Building2,
  CalendarCheck,
  CreditCard,
  FileText,
  Flag,
  Percent,
  Home,
  Inbox,
  Megaphone,
  Receipt,
  RotateCcw,
  Scale,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  Star,
  UserPlus,
  Users,
} from "lucide-react";
import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";
import { can, type BackofficeCapability } from "@/lib/backoffice/capability";
import type { NavGroup, NavItem } from "@/lib/dashboard/nav/types";
import { moneyTab, type MoneyTabKey } from "@/lib/backoffice/money-tabs";
import { opensPricingReferrals } from "@/lib/backoffice/pricing-referral-tabs";
import { opensSystemHealth } from "@/lib/backoffice/system-health-tabs";

/**
 * The one nav definition behind both back-office trees.
 *
 * `/dashboard/admin` and `/dashboard/staff` are one route tree
 * (`(backoffice)/[tree]`); the tree picks the audience and the viewer's role
 * caps it (lib/backoffice/capability.ts). Every item is filtered through
 * `can(cap, surface)`, or for a page of tabs through that page's own gate, so
 * an admin opening the staff tree sees exactly the staff console.
 *
 * Five labelled groups follow Home: what waits for an answer, looking someone
 * up, money, reaching people and running the site. The operator's
 * own settings page is reached from the avatar menu, not from here.
 *
 * The sidebar is COSMETIC. Page guards and route handlers re-check the same
 * matrix keys; hiding an item only keeps the nav honest.
 */

/** Queue counts from `/api/backoffice/nav-counts`, keyed into the shell's badges. */
export type BackofficeBadgeKey =
  | "support"
  | "moderation"
  | "verification"
  | "blogSubmissions"
  | "refunds"
  | "disputes"
  | "payouts"
  | "compliance";

type SurfaceCheck = (surface: BackofficeSurface) => boolean;

/** What admits a viewer to an item: one surface, or the gate of a page of tabs. */
type NavItemGate =
  | { surface: BackofficeSurface }
  | { shownTo: (holds: SurfaceCheck) => boolean };

type NavItemSpec = NavItem &
  NavItemGate & {
    badgeKey?: BackofficeBadgeKey;
    /** The name in a tree that shows only part of the page. */
    staffName?: string;
  };

type NavGroupSpec = {
  label?: string;
  items: NavItemSpec[];
};

const MONEY_ICONS: Record<MoneyTabKey, LucideIcon> = {
  payments: CreditCard,
  refunds: RotateCcw,
  disputes: Scale,
  payouts: Banknote,
  audit: ScrollText,
};

const MONEY_BADGES: Partial<Record<MoneyTabKey, BackofficeBadgeKey>> = {
  refunds: "refunds",
  disputes: "disputes",
  payouts: "payouts",
};

/** A `/money/<key>` section as a sidebar item, whichever group lists it. */
const moneyItem = (key: MoneyTabKey): NavItemSpec => {
  const tab = moneyTab(key);
  return {
    name: tab.label,
    icon: MONEY_ICONS[key],
    path: `money/${key}`,
    surface: tab.surface,
    badgeKey: MONEY_BADGES[key],
  };
};

function groupSpecs(): NavGroupSpec[] {
  return [
    {
      items: [
        // Reaching the tree is the grant, so `users.read` stands in.
        { name: "Home", icon: Home, path: "home", surface: "users.read" },
      ],
    },
    {
      label: "Waiting for an answer",
      items: [
        {
          name: "Support",
          icon: Inbox,
          path: "support",
          surface: "tickets.manage",
          badgeKey: "support",
        },
        {
          // Reports and reported products, one tab each; the badge counts both.
          name: "Reported content",
          icon: Flag,
          path: "moderation",
          surface: "moderation.manage",
          badgeKey: "moderation",
        },
        {
          // One queue for experts and organisations.
          name: "Verification",
          icon: BadgeCheck,
          path: "verification",
          surface: "users.verify",
          badgeKey: "verification",
        },
        {
          // Articles experts submit; the badge counts those waiting for a decision.
          name: "Blog articles",
          icon: FileText,
          path: "blog-submissions",
          surface: "blog.review",
          badgeKey: "blogSubmissions",
        },
        {
          // The badge counts open erasure requests and breaches with a step left.
          name: "Data and privacy",
          icon: ShieldCheck,
          path: "compliance",
          surface: "compliance.manage",
          badgeKey: "compliance",
        },
      ],
    },
    {
      label: "Look someone up",
      items: [
        { name: "People", icon: Users, path: "users", surface: "users.read" },
        {
          // Every organisation, the ones waiting on an operator, and the lead pipeline, one tab each.
          name: "Organisations",
          icon: Building2,
          path: "organizations",
          surface: "organizations.manage",
        },
        {
          // Bookings, with recordings as the last tab.
          name: "Appointments",
          icon: CalendarCheck,
          path: "appointments",
          surface: "appointments.manage",
        },
      ],
    },
    {
      label: "Money",
      items: [
        moneyItem("payments"),
        moneyItem("refunds"),
        moneyItem("disputes"),
        // Expert payouts, earnings holds and organisation payouts, one tab each.
        moneyItem("payouts"),
        // Learner and organisation invoices, the GST register and TDS, one tab each.
        {
          name: "Invoices and tax",
          icon: Receipt,
          path: "invoices",
          surface: "invoices.read",
        },
        // The fee schedule, trial pricing, discount codes and the referral programme, one tab each.
        {
          name: "Prices and referrals",
          icon: Percent,
          path: "referral-credits",
          shownTo: opensPricingReferrals,
        },
      ],
    },
    {
      label: "Reaching people",
      items: [
        {
          // Announcements and the newsletter, one tab each.
          name: "Announcements",
          icon: Megaphone,
          path: "announcements",
          surface: "announcements.manage",
        },
        {
          name: "Feedback",
          icon: Star,
          path: "feedback",
          surface: "feedback.manage",
        },
      ],
    },
    {
      label: "Running the site",
      items: [
        {
          // Job problems, the stuck-work backlog, declared incidents and every job;
          // a viewer who may only read incidents is shown that tab alone.
          name: "System health",
          staffName: "Outages",
          icon: Activity,
          path: "system-jobs",
          shownTo: opensSystemHealth,
        },
        {
          // Maintenance and call quality, one tab each.
          name: "Site settings",
          icon: SlidersHorizontal,
          path: "maintenance",
          surface: "maintenance.manage",
        },
        // Everybody who can reach the console, where People is everybody on the
        // platform. Staff read the roster; its actions are admin-only.
        { name: "Team", icon: UserPlus, path: "team", surface: "team.read" },
        // Every console action, not only money. Admins read every row, staff their own.
        moneyItem("audit"),
      ],
    },
  ];
}

/** A sidebar item's name by its path, as an admin reads it: what a breadcrumb back to that page says. */
export function backofficeNavItemName(path: string): string | undefined {
  return groupSpecs()
    .flatMap((group) => group.items)
    .find((item) => item.path === path)?.name;
}

export function buildBackofficeNav(
  cap: Pick<BackofficeCapability, "tree" | "role" | "audience">,
): NavGroup[] {
  const holds: SurfaceCheck = (surface) => can(cap, surface);
  const admits = (item: NavItemSpec) =>
    "surface" in item ? holds(item.surface) : item.shownTo(holds);
  return groupSpecs()
    .map((g) => ({
      label: g.label,
      items: g.items.filter(admits).map((spec): NavItem => {
        const { icon, path, badgeKey } = spec;
        const name =
          cap.tree === "staff" ? (spec.staffName ?? spec.name) : spec.name;
        return badgeKey ? { name, icon, path, badgeKey } : { name, icon, path };
      }),
    }))
    .filter((g) => g.items.length > 0);
}
