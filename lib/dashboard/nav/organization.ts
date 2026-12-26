import type { OrgRole, Persona } from "@prisma/client";
import {
  BarChart3,
  Briefcase,
  CalendarCheck,
  ClipboardCheck,
  ClipboardList,
  CreditCard,
  FileText,
  GraduationCap,
  Handshake,
  Home,
  LayoutGrid,
  Library,
  LifeBuoy,
  MessageSquare,
  UserCog,
  Users,
  Wallet,
} from "lucide-react";

import { hasOrgPermission, type OrgSurface } from "@/lib/auth/org-permissions";
import { canOpenOrgSettings } from "@/lib/dashboard/org-settings-sections";

import {
  flattenNav,
  type DashboardNav,
  type NavGroup,
  type NavItem,
} from "./types";

export interface OrganizationNavInput {
  orgId: string;
  role: OrgRole;
  /** The membership persona; grants My program and My pay. */
  persona: Persona | null;
  canSponsor: boolean;
  canHost: boolean;
  /** Set when this member also delivers sessions (gates Requests). */
  expertProfileId: string | null;
  /**
   * #1527 decision 6 — a SUSPENDED membership keeps Overview, its booked
   * sessions and their Library files; every other page refuses it server-side.
   */
  suspended?: boolean;
}

type ItemSpec = NavItem & { show?: boolean };

/**
 * The My pay / Co-hosting page gate: the EXPERT persona,
 * or any member holding an expert profile. Every member the nav offers
 * those pages to passes it.
 */
export function deliversForOrg(
  input: Pick<OrganizationNavInput, "role" | "persona" | "expertProfileId">,
): boolean {
  return (
    hasOrgPermission(input, "myArrangement.read") ||
    input.expertProfileId !== null
  );
}

const keep = (items: ItemSpec[]): NavItem[] =>
  items
    .filter((it) => it.show !== false)
    .map(({ show: _show, ...rest }) => rest);

/**
 * Permission-filtered org IA, a pure builder so tests can walk every role ×
 * capability combination. Visibility comes from `org-permissions.ts` — the
 * same matrix page guards and API routes check — ANDed with the structural
 * capability gates. The sidebar is cosmetic; guards stay server-side.
 */
export function buildOrganizationNav(
  input: OrganizationNavInput,
): DashboardNav {
  const { orgId, role, persona, canSponsor, canHost } = input;
  // Every member's own session files (Mine); operations.read adds the
  // Everyone scope inside, so the item itself is ungated.
  const library: NavGroup = {
    items: [{ name: "Library", icon: Library, path: "library" }],
  };
  if (input.suspended) {
    return {
      basePath: `/dashboard/organization/${orgId}`,
      groups: [
        {
          items: [
            { name: "Overview", icon: Home, path: "home" },
            { name: "Appointments", icon: CalendarCheck, path: "appointments" },
            ...library.items,
          ],
        },
      ],
      support: null,
      mobileTabs: ["home", "appointments"],
    };
  }
  const can = (surface: OrgSurface) =>
    hasOrgPermission({ role, persona }, surface);
  // Nav ⊆ page: the My pay / Co-hosting pages admit anyone who
  // `deliversForOrg`; the nav offers them to experts only.
  const isExpertHost = can("myArrangement.read") && canHost;
  // Viewers who manage offerings read co-hosts as a tab of Offerings, so
  // Co-hosting is the entry of the experts who don't.
  const managesOfferings = canHost && can("catalog.manage");

  // The viewer's own pages; each item is gated, so most members see few.
  const own: ItemSpec[] = [
    { name: "Overview", icon: Home, path: "home" },
    {
      name: "My program",
      icon: GraduationCap,
      path: "my-program",
      show: can("myProgram.read") && canSponsor,
    },
    {
      name: "My pay",
      icon: UserCog,
      path: "compensation",
      show: isExpertHost,
    },
    // Any ACTIVE member: learners attend and experts deliver org sessions.
    { name: "Appointments", icon: CalendarCheck, path: "appointments" },
    {
      // The profile is the real predicate: an OWNER who delivers gets it too.
      // Same test as the page, which redirects without a profile (#1527 P1-10).
      name: "Booking requests",
      icon: ClipboardCheck,
      path: "requests",
      show: input.expertProfileId !== null && canHost,
    },
    {
      name: "Co-hosting",
      icon: Handshake,
      path: "collaborations",
      show: isExpertHost && !managesOfferings,
    },
    // Org-scoped by route; Stream only returns channels the viewer is in.
    { name: "Messages", icon: MessageSquare, path: "messages" },
    ...library.items,
  ];

  const people: ItemSpec[] = [
    {
      // Every member gets the names-only directory; members.read gets the
      // full table inside (#1527 decision 3).
      name: "Members",
      icon: Users,
      path: "members",
      show: can("members.directory"),
    },
  ];

  const paying: ItemSpec[] = [
    {
      name: "Programs",
      icon: Briefcase,
      path: "programs",
      show: canSponsor && can("programs.read"),
    },
    {
      name: "Contracts",
      icon: FileText,
      path: "contracts",
      show: canSponsor && can("contracts.read"),
    },
    {
      name: "Billing",
      icon: CreditCard,
      path: "billing",
      show: canSponsor && can("billing.read"),
    },
  ];

  const hosting: ItemSpec[] = [
    {
      name: "Offerings",
      icon: LayoutGrid,
      path: "catalog",
      show: managesOfferings,
    },
    {
      name: "Payouts",
      icon: Wallet,
      path: "payouts",
      show: canHost && can("payouts.read"),
    },
  ];

  const records: ItemSpec[] = [
    {
      name: "Reports",
      icon: BarChart3,
      path: "analytics",
      show: can("operations.read"),
    },
    {
      // Data permissions is a tab of this page (consent.read).
      name: "Activity log",
      icon: ClipboardList,
      path: "audit",
      show: can("audit.read"),
    },
  ];

  const groups: NavGroup[] = [
    { items: keep(own) },
    { label: "People", items: keep(people) },
    { label: "Paying for members", items: keep(paying) },
    { label: "Hosting experts", items: keep(hosting) },
    { label: "Records", items: keep(records) },
    {
      // Org triage (metadata only) and org-tagged cases; each tab carries its
      // own gate. The Help menu's personal row reads "My support cases".
      items: [{ name: "Help & support", icon: LifeBuoy, path: "support" }],
    },
  ].filter((g) => g.items.length > 0);
  return {
    basePath: `/dashboard/organization/${orgId}`,
    groups,
    // The org's own `support` is operator triage (operations.read), not the
    // viewer's requests; the shell fills in their personal page (#1527).
    support: null,
    mobileTabs: organizationMobileTabs(groups, role),
  };
}

/**
 * Operators get Overview · Appointments · Members · Billing|Payouts; members
 * get Overview · Appointments · Messages.
 */
function organizationMobileTabs(groups: NavGroup[], role: OrgRole): string[] {
  const paths = new Set(groups.flatMap((g) => g.items.map((i) => i.path)));
  const has = (p: string) => paths.has(p);
  let money: string | null = null;
  if (has("billing")) money = "billing";
  else if (has("payouts")) money = "payouts";
  // Members is in every nav now (the directory); the operator layout keys on
  // the full roster grant instead (#1527).
  const operatorMembers =
    has("members") && hasOrgPermission({ role }, "members.read");

  if (operatorMembers || money) {
    return ["home", "appointments", operatorMembers ? "members" : null, money]
      .filter((p): p is string => p !== null)
      .slice(0, 4);
  }
  return ["home", "appointments", "messages"];
}

export const ORGANIZATION_PAGE_LABELS: Record<string, string> = {
  home: "Overview",
  "my-program": "My program",
  compensation: "My pay",
  collaborations: "Co-hosting",
  appointments: "Appointments",
  messages: "Messages",
  requests: "Booking requests",
  members: "Members",
  catalog: "Offerings",
  cohosts: "Co-hosts",
  programs: "Programs",
  contracts: "Contracts",
  library: "Library",
  documents: "Session documents",
  recordings: "Session recordings",
  support: "Help & support",
  evidence: "Evidence requests",
  activity: "Member support activity",
  billing: "Billing",
  payouts: "Payouts",
  analytics: "Reports",
  audit: "Activity log",
  consent: "Data permissions",
  settings: "Organization settings",
  general: "General",
  branding: "Branding",
  sso: "Domains & SSO",
  webhooks: "Webhooks",
  "data-exports": "Data exports",
  new: "New",
  add: "Add people",
  change: "Change what it gives",
  renew: "Renew or change",
};

/**
 * #1762-11 — true when `href` lands on an org page this viewer's nav offers,
 * so Home's CTAs never point at a page that would bounce them. Settings is
 * in the avatar menu and mobile Menu, not the rail: it opens when the role holds any settings section.
 */
export function canOpenOrgPage(
  input: Omit<OrganizationNavInput, "orgId">,
  href: string,
): boolean {
  const match = /\/dashboard\/organization\/[^/?#]+\/([^/?#]+)/.exec(href);
  if (!match) return true;
  if (match[1] === "settings") {
    return !input.suspended && canOpenOrgSettings(input.role);
  }
  const nav = buildOrganizationNav({ ...input, orgId: "_" });
  return flattenNav(nav).some((item) => item.path === match[1]);
}
