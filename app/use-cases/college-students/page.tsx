import type { Metadata } from "next";
import {
  Briefcase,
  CalendarClock,
  ChartColumn,
  Code,
  FileText,
  GraduationCap,
  MessageSquare,
  Network,
  Package,
  Presentation,
  RefreshCcw,
  ShieldCheck,
  Star,
  Users,
  Video,
} from "lucide-react";
import { Suspense } from "react";

import { RecruitBand, SearchClosing } from "@/components/marketing/Bands";
import {
  CompareTable,
  FeatureGrid,
  Numbered,
  Quotes,
  Showcase,
  Tiles,
  Timeline,
} from "@/components/marketing/Blocks";
import { ExpertGrid } from "@/components/marketing/ExpertGrid";
import { Faqs } from "@/components/marketing/Faqs";
import {
  BookingMockup,
  CallMockup,
  NotesMockup,
} from "@/components/marketing/Mockups";
import { SearchHero } from "@/components/marketing/SearchHero";
import { Section } from "@/components/marketing/Section";
import { StickyCta } from "@/components/marketing/StickyCta";
import type { Quote } from "@/components/marketing/types";

import { COPY } from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  title: "Career Guidance for College Students in India | Familiarise",
  description:
    "Placement season, off-campus hunting, and the job-vs-GATE-vs-CAT-vs-GRE fork — talk 1:1 with people who have already run them. Rupee pricing on the profile, full refund 24 hours ahead.",
};

const search = (term: string) =>
  `/explore/experts?search=${encodeURIComponent(term)}`;

const TOPICS = [
  {
    label: "Interview prep",
    href: search("Interview Prep"),
    icon: MessageSquare,
  },
  { label: "DSA", href: search("DSA"), icon: Code },
  { label: "System design", href: search("System Design"), icon: Network },
  { label: "Data science", href: search("Data Science"), icon: ChartColumn },
  { label: "Technology", href: search("Technology"), icon: Video },
  { label: "Business", href: search("Business"), icon: Briefcase },
  { label: "Creative arts", href: search("Creative Arts"), icon: Presentation },
  { label: "Education", href: search("Education"), icon: GraduationCap },
];

const FORMATS = [
  {
    title: "1:1 sessions",
    description: "One person, one call, one question you need settled.",
    href: "/explore/experts",
    icon: Video,
  },
  {
    title: "Mentorship",
    description: "The same expert with you over weeks or months.",
    href: "/use-cases/mentorship",
    icon: CalendarClock,
  },
  {
    title: "Classes",
    description: "A structured course, taken with a group.",
    href: "/explore/programs?tab=class",
    icon: Users,
  },
  {
    title: "Webinars",
    description: "A live talk you can join for a single topic.",
    href: "/explore/programs?tab=webinar",
    icon: Presentation,
  },
  {
    title: "Digital products",
    description: "Guides and material an expert has already written.",
    href: "/explore/products",
    icon: Package,
  },
];

const HOW = [
  {
    title: "Pick a person and a slot",
    description:
      "Price, session length and reviews are on the profile before you book.",
    points: [
      "Search by company, skill or topic",
      "Pay in rupees by UPI, card or net banking",
      "No cohort fee and no income-share agreement",
    ],
    visual: <BookingMockup session="Resume review" />,
  },
  {
    title: "Send your work ahead",
    description:
      "Attach your resume or portfolio so the call is spent talking, not reading.",
    points: [
      "Documents attach to the booking",
      "Experts can return them with review notes",
    ],
    visual: <NotesMockup />,
  },
  {
    title: "Meet inside Familiarise",
    description: "Join the video call from your booking. No separate app.",
    points: [
      "Video call and chat in one place",
      "Leave a review once the session is done",
    ],
    visual: <CallMockup />,
  },
];

const PROMISES = [
  {
    title: "Full refund 24 hours ahead",
    description:
      "The terms are recorded against your booking when you pay. If your expert cancels, you are refunded in full.",
    icon: RefreshCcw,
  },
  {
    title: "Reschedule when a drive clashes",
    description:
      "Move a session yourself with more than 24 hours to go. Each side can move it twice.",
    icon: CalendarClock,
  },
  {
    title: "Reviewed documents",
    description:
      "Experts submit identity and credential documents, and our staff check them before a profile is marked Verified.",
    icon: ShieldCheck,
  },
  {
    title: "Reviews from real bookings",
    description: "Only someone who completed a session can leave one.",
    icon: Star,
  },
  {
    title: "Chat on the platform",
    description: "Keep the conversation next to the booking it belongs to.",
    icon: MessageSquare,
  },
  {
    title: "Notes on your work",
    description: "Get your resume back with comments you can act on.",
    icon: FileText,
  },
];

/** Stays empty until students give us words we may publish. */
const QUOTES: Quote[] = [];

export default function CollegeStudentsPage() {
  const { hero, pains, spine, sessions, comparison, faqs, closing } = COPY;
  return (
    <div className="w-full pb-24 md:pb-0">
      <SearchHero
        eyebrow={hero.eyebrow}
        titleLead={hero.titleLead}
        titleAccent={hero.titleAccent}
        subtitle={hero.subtitle}
        searchLabel="Company, skill or topic"
        popular={TOPICS.slice(0, 3)}
        assurances={hero.assurances}
        visual={<BookingMockup session="Mock interview" />}
      />
      <Section title="What do you need this month?">
        <Tiles items={TOPICS} />
      </Section>
      <Section title={pains.title} intro={pains.intro} tone="amber">
        <Numbered items={pains.items} />
      </Section>
      <Suspense fallback={null}>
        <ExpertGrid
          title="Experts you can book"
          intro="Open a profile to see the price, session length and reviews."
        />
      </Suspense>
      <Section title={sessions.title} intro={sessions.intro} tone="indigo">
        <Numbered items={sessions.items} />
      </Section>
      <Section title="From search to session">
        <Showcase items={HOW} />
      </Section>
      <Section title={spine.title} intro={spine.intro} tone="lime">
        <Timeline items={spine.items} />
        <p className="mt-6 text-fluid-sm text-muted-foreground">
          {spine.footnote}
        </p>
      </Section>
      <Section title="More than one kind of help">
        <FeatureGrid items={FORMATS} />
      </Section>
      <Section title={comparison.title} intro={comparison.intro} tone="indigo">
        <CompareTable
          columns={[...comparison.alternatives, comparison.ourLabel]}
          rows={comparison.rows.map((row) => ({
            criterion: row.criterion,
            values: [...row.alternatives, row.ours],
          }))}
        />
        <p className="mt-6 text-fluid-sm text-muted-foreground">
          {comparison.footnote}
        </p>
      </Section>
      <Section title="What you can count on">
        <FeatureGrid items={PROMISES} />
        <Quotes items={QUOTES} />
      </Section>
      <RecruitBand
        title="Already placed? Teach the batch behind you."
        description="Set your own price and hours, and help students with the season you just finished."
        cta={{ label: "Become an expert", href: "/become-an-expert" }}
      />
      <Faqs title={faqs.title} intro={faqs.intro} items={faqs.items} />
      <SearchClosing
        title={closing.title}
        description={closing.description}
        searchLabel="Company, skill or topic"
        reassurance={closing.reassurance}
      />
      <StickyCta cta={hero.primaryCta} />
    </div>
  );
}
