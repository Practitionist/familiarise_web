import type { LucideIcon } from "lucide-react";
import {
  Activity,
  BadgeCheck,
  Banknote,
  BarChart3,
  Building2,
  CalendarCheck,
  CreditCard,
  FileText,
  FileWarning,
  Film,
  Percent,
  Home,
  Inbox,
  ListChecks,
  Megaphone,
  Receipt,
  RotateCcw,
  Scale,
  ScrollText,
  Shield,
  Star,
  UserPlus,
  Users,
  Video,
  Wrench,
} from "lucide-react";
import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";
import {
  can,
  type BackofficeCapability,
  type BackofficeTree,
} from "@/lib/backoffice/capability";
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
 * Five labelled groups follow Home: the queues that wait on a person, the
 * customers' records, money, growth and the platform itself. The operator's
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
    /** Restrict this item to one tree when both can't host it. */
    only?: BackofficeTree;
    badgeKey?: BackofficeBadgeKey;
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
        // Admin's landing; staff land on the Support inbox. Reaching the tree
        // is the grant, so `users.read` stands in.
        {
          name: "Home",
          icon: Home,
          path: "home",
          surface: "users.read",
          only: "admin",
        },
      ],
    },
    {
      label: "Queues",
      items: [
        {
          name: "Support inbox",
          icon: Inbox,
          path: "support",
          surface: "tickets.manage",
          badgeKey: "support",
        },
        {
          // Reports and reported products, one tab each; the badge counts both.
          name: "Moderation",
          icon: Shield,
          path: "moderation",
          surface: "moderation.manage",
          badgeKey: "moderation",
        },
        {
          // One queue for experts and organizations.
          name: "Verification",
          icon: BadgeCheck,
          path: "verification",
          surface: "users.verify",
          badgeKey: "verification",
        },
        {
          // Articles experts submit; the badge counts those waiting for a decision.
          name: "Blog submissions",
          icon: FileText,
          path: "blog-submissions",
          surface: "blog.review",
          badgeKey: "blogSubmissions",
        },
        {
          // The badge counts open erasure requests and breaches with a step left.
          name: "Compliance",
          icon: FileWarning,
          path: "compliance",
          surface: "compliance.manage",
          badgeKey: "compliance",
        },
      ],
    },
    {
      label: "Customers",
      items: [
        { name: "Users", icon: Users, path: "users", surface: "users.read" },
        {
          // Every organisation, the ones waiting on an operator, and the lead pipeline, one tab each.
          name: "Organizations",
          icon: Building2,
          path: "organizations",
          surface: "organizations.manage",
        },
        {
          name: "Appointments",
          icon: CalendarCheck,
          path: "appointments",
          surface: "appointments.manage",
        },
        {
          name: "Recordings",
          icon: Film,
          path: "recordings",
          surface: "recordings.read",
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
          name: "Invoices & tax",
          icon: Receipt,
          path: "invoices",
          surface: "invoices.read",
        },
        // The fee schedule, trial pricing, discount codes and the referral programme, one tab each.
        {
          name: "Pricing & referrals",
          icon: Percent,
          path: "referral-credits",
          shownTo: opensPricingReferrals,
        },
      ],
    },
    {
      label: "Growth",
      items: [
        {
          name: "Announcements",
          icon: Megaphone,
          path: "announcements",
          surface: "announcements.manage",
        },
        {
          name: "Newsletter",
          icon: ListChecks,
          path: "newsletter",
          surface: "newsletter.manage",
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
      label: "Platform",
      items: [
        {
          // Job problems, the stuck-work backlog, declared incidents and every job;
          // a viewer who may only read incidents is shown that tab alone.
          name: "System health",
          icon: Activity,
          path: "system-jobs",
          shownTo: opensSystemHealth,
        },
        {
          name: "Maintenance",
          icon: Wrench,
          path: "maintenance",
          surface: "maintenance.manage",
        },
        {
          name: "Video quality",
          icon: Video,
          path: "video-config",
          surface: "videoConfig.manage",
        },
        // Everybody who can reach the console, where Users is everybody on the
        // platform. Staff read the roster; its actions are admin-only.
        { name: "Team", icon: UserPlus, path: "team", surface: "team.read" },
        {
          name: "Metrics",
          icon: BarChart3,
          path: "metrics",
          surface: "analytics.read",
        },
        // Every console action, not only money. Admins read every row, staff their own.
        moneyItem("audit"),
      ],
    },
  ];
}

/** A sidebar item's name by its path, whoever is looking: what a breadcrumb back to that page says. */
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
      items: g.items
        .filter((it) => (!it.only || it.only === cap.tree) && admits(it))
        .map(({ name, icon, path, badgeKey }): NavItem =>
          badgeKey ? { name, icon, path, badgeKey } : { name, icon, path },
        ),
    }))
    .filter((g) => g.items.length > 0);
}
