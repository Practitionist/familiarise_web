import {
  CalendarCheck,
  CalendarClock,
  ExternalLink,
  FileText,
  Gift,
  Handshake,
  Home,
  Inbox,
  LayoutGrid,
  Library,
  LifeBuoy,
  MessageSquare,
  Package,
  PenLine,
  Settings,
  Star,
  UserRound,
  UsersRound,
  Video,
  Wallet,
} from "lucide-react";

import { SellableKindSchema } from "../sell-pages";
import { personalSupportLinks, type DashboardNav } from "./types";

/**
 * Expert IA: Sell is what the expert offers, Studio what they made in
 * sessions, and My purchases what they bought.
 */
export function buildExpertNav(expertId: string): DashboardNav {
  const publicHref = `/explore/experts/${expertId}`;
  const basePath = `/dashboard/expert/${expertId}`;
  return {
    basePath,
    groups: [
      { items: [{ name: "Home", icon: Home, path: "home" }] },
      {
        label: "Inbox",
        items: [
          {
            name: "Booking requests",
            icon: Inbox,
            path: "requests",
            badgeKey: "requests",
          },
          {
            name: "Messages",
            icon: MessageSquare,
            path: "messages",
            badgeKey: "messages",
          },
          { name: "Collaborations", icon: Handshake, path: "collaborations" },
        ],
      },
      {
        label: "Calendar",
        items: [
          { name: "Appointments", icon: CalendarCheck, path: "appointments" },
          { name: "Availability", icon: CalendarClock, path: "availability" },
        ],
      },
      {
        label: "Sell",
        items: [
          {
            name: "1:1 & mentorships",
            icon: UserRound,
            path: "sell/sessions",
          },
          { name: "Group programs", icon: UsersRound, path: "sell/programs" },
        ],
      },
      {
        label: "Studio",
        items: [
          { name: "Overview", icon: LayoutGrid, path: "studio" },
          { name: "Recordings", icon: Video, path: "recordings" },
          { name: "Session documents", icon: FileText, path: "documents" },
          { name: "My products", icon: Package, path: "products" },
          { name: "Write for the blog", icon: PenLine, path: "blog" },
        ],
      },
      {
        label: "Money",
        items: [
          { name: "Earnings & payouts", icon: Wallet, path: "earnings" },
          { name: "Invite & earn", icon: Gift, path: "referrals" },
        ],
      },
      {
        label: "Reputation",
        items: [{ name: "Reviews", icon: Star, path: "reviews" }],
      },
      // The expert as a buyer; the path keeps the address old receipts use.
      { items: [{ name: "My purchases", icon: Library, path: "library" }] },
      {
        label: "Settings & help",
        items: [
          { name: "Help & support", icon: LifeBuoy, path: "support" },
          { name: "Settings", icon: Settings, path: "settings" },
        ],
      },
    ],
    support: personalSupportLinks(`${basePath}/support`),
    mobileTabs: ["home", "requests", "appointments", "messages"],
    pinnedCta: {
      label: "View public page",
      href: publicHref,
      icon: ExternalLink,
      external: true,
      copyText: publicHref,
    },
  };
}

/**
 * The expert nav with the header's public-page link: copying the signed share
 * link, and gone while the expert is known not to be VERIFIED (that page answers 404).
 */
export function expertNavWithPublicPage(
  expertId: string,
  shareHref: string,
  verificationStatus: string | null | undefined,
): DashboardNav {
  const built = buildExpertNav(expertId);
  if (!built.pinnedCta) return built;
  if (verificationStatus && verificationStatus !== "VERIFIED") {
    return { ...built, pinnedCta: undefined };
  }
  return { ...built, pinnedCta: { ...built.pinnedCta, copyText: shareHref } };
}

export const EXPERT_PAGE_LABELS: Record<string, string> = {
  home: "Home",
  messages: "Messages",
  appointments: "Appointments",
  participants: "Participants",
  classes: "Class",
  class: "Class",
  consultation: "Consultation",
  mentorship: "Mentorship",
  webinars: "Webinar",
  webinar: "Webinar",
  offerings: "Sell",
  "digital-product": "Digital product",
  sell: "Sell",
  sessions: "1:1 & mentorships",
  programs: "Group programs",
  products: "My products",
  studio: "Studio",
  blog: "Write for the blog",
  availability: "Availability",
  requests: "Booking requests",
  timings: "Set times",
  allocate: "Set times",
  reschedule: "Reschedule",
  collaborations: "Collaborations",
  reviews: "Reviews",
  recordings: "Recordings",
  documents: "Session documents",
  library: "My purchases",
  earnings: "Earnings & payouts",
  referrals: "Invite & earn",
  settings: "Settings",
  // Settings hub sections: one URL each, so one crumb each.
  profile: "Profile",
  experience: "Experience & education",
  verification: "Verification",
  booking: "Booking mode",
  "get-paid": "Get paid",
  payouts: "Payouts",
  notifications: "Notifications",
  support: "Help & support",
  evidence: "Evidence requests",
  reports: "Reports & appeals",
  feedback: "Product feedback",
  edit: "Edit",
  new: "New",
};

// These have only child pages; linking their crumb would prefetch a 404.
export const EXPERT_PATHLESS_SEGMENTS: ReadonlySet<string> = new Set([
  "participants",
  "sell",
  "payouts",
]);

/** An editor's first crumb: Studio's Products for a digital product, else Sell. */
export const expertOfferingsRootLabel = (
  typeSegment: string | undefined,
): string =>
  typeSegment === "digital-product" ? EXPERT_PAGE_LABELS.products : "Sell";

export const EXPERT_OFFERING_TYPE_SEGMENTS: ReadonlySet<string> = new Set(
  SellableKindSchema.options,
);
