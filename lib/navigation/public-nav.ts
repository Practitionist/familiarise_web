import type { ElementType } from "react";
import {
  Search,
  Users,
  GraduationCap,
  Briefcase,
  ArrowRightLeft,
  Compass,
  UserCheck,
  Building2,
  Mail,
  Presentation,
  FileText,
  ShieldCheck,
  Video,
  Wallet,
} from "lucide-react";
import { domainPath } from "@/lib/explore/domain-slug";

export interface NavDropdownItem {
  label: string;
  href: string;
  description: string;
  icon: ElementType;
}

export interface NavCategoryChip {
  label: string;
  href: string;
}

/** A titled column inside a mega-menu panel. */
export interface NavColumn {
  heading: string;
  items: NavDropdownItem[];
}

export interface NavDropdownGroup {
  label: string;
  /** Single-column panel (w-80) vs multi-column mega panel. */
  variant: "list" | "mega";
  columns: NavColumn[];
  categoryChips?: NavCategoryChip[];
  categoryHeading?: string;
}

export interface NavFlatLink {
  label: string;
  href: string;
}

// Every entry is a distinct destination. A filtered view of a listing is only
// here when it is a page of its own (a field page), never a sort order or an anchor.
const EXPLORE_COLUMNS: NavColumn[] = [
  {
    heading: "Browse",
    items: [
      {
        label: "Find experts",
        href: "/explore/experts",
        description: "Verified experts across every field",
        icon: Search,
      },
      {
        label: "Classes",
        href: "/explore/programs?tab=class",
        description: "Multi-session classes with a curriculum",
        icon: GraduationCap,
      },
      {
        label: "Webinars",
        href: "/explore/programs?tab=webinar",
        description: "Single live sessions with an expert",
        icon: Presentation,
      },
      {
        label: "Digital products",
        href: "/explore/products",
        description: "E-books, templates and packs. Pay once, keep it",
        icon: FileText,
      },
      {
        label: "Colleges and academies",
        href: "/explore/enterprise/organisations",
        description: "Their experts, classes and products",
        icon: Building2,
      },
    ],
  },
  {
    heading: "By goal",
    items: [
      {
        label: "College students",
        href: "/use-cases/college-students",
        description: "Get career guidance before you graduate",
        icon: GraduationCap,
      },
      {
        label: "Early-career professionals",
        href: "/use-cases/early-career",
        description: "Accelerate your first 1–5 years",
        icon: Briefcase,
      },
      {
        label: "Career switchers",
        href: "/use-cases/career-switchers",
        description: "Navigate the service-to-product transition",
        icon: ArrowRightLeft,
      },
    ],
  },
];

export const EXPLORE_FIELDS = [
  "Technology",
  "Business",
  "Creative Arts",
  "Education",
  "Health",
  "Personal Development",
] as const;

export const EXPLORE_CATEGORIES: NavCategoryChip[] = EXPLORE_FIELDS.map(
  (name) => ({
    label: name === "Personal Development" ? "Personal Dev" : name,
    href: domainPath(name),
  }),
);

const HOW_IT_WORKS_COLUMNS: NavColumn[] = [
  {
    heading: "How it works",
    items: [
      {
        label: "Overview",
        href: "/how-it-works",
        description: "Booking, meeting and refunds, step by step",
        icon: Compass,
      },
      {
        label: "One-to-one calls",
        href: "/one-to-one",
        description: "One private video call with an expert",
        icon: Video,
      },
      {
        label: "Mentorship",
        href: "/mentorship",
        description: "The same expert over weeks or months",
        icon: UserCheck,
      },
      {
        label: "How classes work",
        href: "/classes",
        description: "Live sessions on set dates, with a group",
        icon: GraduationCap,
      },
      {
        label: "How webinars work",
        href: "/webinars",
        description: "One live topic, with your questions",
        icon: Presentation,
      },
      {
        label: "How digital products work",
        href: "/digital-products",
        description: "Files and videos you keep",
        icon: FileText,
      },
    ],
  },
];

const BUSINESS_COLUMNS: NavColumn[] = [
  {
    heading: "For business",
    items: [
      {
        label: "Overview",
        href: "/enterprise",
        description: "Familiarise for organisations",
        icon: Building2,
      },
      {
        label: "Team training",
        href: "/enterprise/team-training",
        description: "Licensed seats for a whole cohort",
        icon: GraduationCap,
      },
      {
        label: "Corporate mentorship",
        href: "/enterprise/corporate-mentorship",
        description: "Credit pools for 1:1 expert sessions",
        icon: Users,
      },
      {
        label: "For institutions",
        href: "/enterprise/institutions",
        description: "Funded expert access for student batches",
        icon: GraduationCap,
      },
      {
        label: "How funding works",
        href: "/enterprise/funding",
        description: "Seats, credits, wallet, invoice and overage",
        icon: Wallet,
      },
      {
        label: "Security",
        href: "/enterprise/security",
        description: "Access, consent, recordings and billing records",
        icon: ShieldCheck,
      },
      {
        label: "Book a demo",
        href: "/enterprise/demo",
        description: "Tell us what your organisation needs",
        icon: Mail,
      },
    ],
  },
];

export const NAV_GROUPS: NavDropdownGroup[] = [
  {
    label: "Explore",
    variant: "mega",
    columns: EXPLORE_COLUMNS,
    categoryChips: EXPLORE_CATEGORIES,
    categoryHeading: "Browse by field",
  },
  {
    label: "How it works",
    variant: "list",
    columns: HOW_IT_WORKS_COLUMNS,
  },
  { label: "For business", variant: "list", columns: BUSINESS_COLUMNS },
];

/** Plain links after the dropdowns. */
export const NAV_FLAT_LINKS: NavFlatLink[] = [
  { label: "Pricing", href: "/pricing" },
  { label: "Become an expert", href: "/become-an-expert" },
];
