import type { LucideIcon } from "lucide-react";
import {
  Activity,
  BadgeCheck,
  Banknote,
  BarChart3,
  Building2,
  CalendarCheck,
  Coins,
  CreditCard,
  FileWarning,
  Film,
  Gauge,
  Gift,
  Handshake,
  Percent,
  Home,
  Inbox,
  Landmark,
  ListChecks,
  Megaphone,
  Package,
  Receipt,
  RefreshCw,
  RotateCcw,
  Scale,
  ScrollText,
  Shield,
  Star,
  UserPlus,
  Users,
  Video,
  Wrench,
  Target,
} from "lucide-react";
import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";
import {
  can,
  type BackofficeCapability,
  type BackofficeTree,
} from "@/lib/backoffice/capability";
import type { NavGroup, NavItem } from "@/lib/dashboard/nav/types";
import { moneyTab, type MoneyTabKey } from "@/lib/backoffice/money-tabs";

/**
 * The one nav definition behind both back-office trees.
 *
 * `/dashboard/admin` and `/dashboard/staff` are one route tree
 * (`(backoffice)/[tree]`); the tree picks the audience and the viewer's role
 * caps it (lib/backoffice/capability.ts). Every item is filtered through
 * `can(cap, surface)`, so an admin opening the staff tree sees exactly the
 * staff console.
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
  | "refunds"
  | "disputes"
  | "payouts"
  | "compliance";

type NavItemSpec = NavItem & {
  surface: BackofficeSurface;
  /** Structural condition (a feature flag, an empty feature), ANDed with the matrix. */
  show?: boolean;
  /** Restrict this item to one tree when both can't host it. */
  only?: BackofficeTree;
  badgeKey?: BackofficeBadgeKey;
};

type NavGroupSpec = {
  label?: string;
  items: NavItemSpec[];
};

export interface BackofficeNavOptions {
  /** ENABLE_TDS_ADMIN_VIEW. Hides the item when the page would 404. */
  showTds?: boolean;
  /** A second admin exists to approve, or a proposal is still open. */
  showApprovals?: boolean;
}

const MONEY_ICONS: Record<MoneyTabKey, LucideIcon> = {
  payments: CreditCard,
  refunds: RotateCcw,
  disputes: Scale,
  payouts: Banknote,
  "org-payouts": Landmark,
  earnings: Coins,
  approvals: ListChecks,
  "support-spend": Gauge,
  audit: ScrollText,
};

const MONEY_BADGES: Partial<Record<MoneyTabKey, BackofficeBadgeKey>> = {
  refunds: "refunds",
  disputes: "disputes",
  payouts: "payouts",
};

/** A `/money/<key>` section as a sidebar item, whichever group lists it. */
const moneyItem = (key: MoneyTabKey, show?: boolean): NavItemSpec => {
  const tab = moneyTab(key);
  return {
    name: tab.label,
    icon: MONEY_ICONS[key],
    path: `money/${key}`,
    surface: tab.surface,
    badgeKey: MONEY_BADGES[key],
    show,
  };
};

function groupSpecs({
  showTds = false,
  showApprovals = false,
}: BackofficeNavOptions): NavGroupSpec[] {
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
          // The badge counts open reports, product reports included.
          name: "Moderation",
          icon: Shield,
          path: "moderation",
          surface: "moderation.manage",
          badgeKey: "moderation",
        },
        // Reported products are a moderation queue; a takedown needs moderation.manage.
        {
          name: "Products",
          icon: Package,
          path: "products",
          surface: "moderation.manage",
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
          name: "Organizations",
          icon: Building2,
          path: "organizations",
          surface: "organizations.manage",
        },
        {
          name: "Leads",
          icon: Target,
          path: "leads",
          surface: "leads.manage",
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
        {
          name: "Collaborations",
          icon: Handshake,
          path: "collaborations",
          surface: "payouts.read",
        },
      ],
    },
    {
      label: "Money",
      items: [
        moneyItem("payments"),
        moneyItem("refunds"),
        moneyItem("disputes"),
        moneyItem("payouts"),
        moneyItem("org-payouts"),
        moneyItem("earnings"),
        moneyItem("approvals", showApprovals),
        moneyItem("support-spend"),
        {
          name: "Invoices",
          icon: Receipt,
          path: "invoices",
          surface: "invoices.read",
        },
        {
          name: "Subscriptions",
          icon: RefreshCw,
          path: "subscriptions",
          surface: "subscriptions.read",
        },
        {
          name: "Referral credits",
          icon: Gift,
          path: "referral-credits",
          surface: "referrals.read",
        },
        {
          name: "Platform fees",
          icon: Percent,
          path: "platform-fees",
          surface: "payments.read",
        },
        {
          name: "TDS",
          icon: Landmark,
          path: "tds",
          surface: "tds.read",
          show: showTds,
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
          // Job problems, the stuck-work backlog, declared incidents and every job.
          name: "System health",
          icon: Activity,
          path: "system-jobs",
          surface: "systemJobs.manage",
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

export function buildBackofficeNav(
  cap: Pick<BackofficeCapability, "tree" | "role" | "audience">,
  options: BackofficeNavOptions = {},
): NavGroup[] {
  return groupSpecs(options)
    .map((g) => ({
      label: g.label,
      items: g.items
        .filter(
          (it) =>
            it.show !== false &&
            (!it.only || it.only === cap.tree) &&
            can(cap, it.surface),
        )
        .map(({ surface: _s, show: _show, only: _only, ...rest }) => rest),
    }))
    .filter((g) => g.items.length > 0);
}
