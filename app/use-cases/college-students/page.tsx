import type { Metadata } from "next";
import { Suspense } from "react";

import { RecruitBand, SearchClosing } from "@/components/marketing/Bands";
import {
  CompareTable,
  Entries,
  LinkRows,
  PhotoBeside,
  Quotes,
  Showcase,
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

import { COMPARISON, FAQS, HERO, NEEDS, SEASON, SITUATIONS } from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  title: "Career Guidance for College Students in India | Familiarise",
  description:
    "Placement season, off-campus hunting, and the job-vs-GATE-vs-CAT-vs-GRE fork — talk 1:1 with people who have already run them. Rupee pricing on the profile, full refund 24 hours ahead.",
};

const HOW = [
  {
    title: "Pick a person and a slot",
    description:
      "Their price, session length and reviews are on the profile. Choose a time and pay in rupees. Some experts approve your request first, and you pay after that.",
    visual: <BookingMockup session="Resume review" />,
  },
  {
    title: "Add your resume once it is confirmed",
    description:
      "Upload it from the booking's Documents page so your expert can read it before the call. They can reply with written feedback or a file.",
    visual: <NotesMockup />,
  },
  {
    title: "Join the call from your booking",
    description:
      "Video and chat run inside Familiarise. When the session is done you can leave a review.",
    visual: <CallMockup />,
  },
];

/** Stays empty until students give us words we may publish. */
const QUOTES: Quote[] = [];

export default function CollegeStudentsPage() {
  return (
    <div className="w-full pb-24 md:pb-0">
      <SearchHero
        eyebrow={HERO.eyebrow}
        title={HERO.title}
        subtitle={HERO.subtitle}
        searchLabel="Company, skill or topic"
        note={HERO.note}
        visual={<BookingMockup session="Mock interview" />}
      />
      <Section title="What do you want help with?" tone="lime">
        <LinkRows items={NEEDS} />
      </Section>
      <Section title={SITUATIONS.title} intro={SITUATIONS.intro} split>
        <Entries items={SITUATIONS.items} />
      </Section>
      <Suspense fallback={null}>
        <ExpertGrid
          title="Experts you can book"
          intro="Open a profile to see the price, session length and reviews."
        />
      </Suspense>
      <Section title="From search to session">
        <Showcase items={HOW} />
      </Section>
      <Section title={SEASON.title} intro={SEASON.intro} tone="ink">
        <Timeline items={SEASON.items} />
      </Section>
      <Section title={COMPARISON.title}>
        <CompareTable columns={COMPARISON.columns} rows={COMPARISON.rows} />
      </Section>
      <Section title="After your first call">
        <PhotoBeside
          src="/images/fields/technology.webp"
          alt="A desk with a keyboard, tablet and notebook seen from above"
        >
          <LinkRows
            items={[
              {
                title: "Book again",
                description: "Another mock round before the drive.",
                href: "/explore/experts",
              },
              {
                title: "Get a mentor",
                description: "The same expert over weeks or months.",
                href: "/use-cases/mentorship",
              },
              {
                title: "Join a class",
                description: "A structured course with a group.",
                href: "/explore/programs?tab=class",
              },
              {
                title: "Attend a webinar",
                description: "One topic, live.",
                href: "/explore/programs?tab=webinar",
              },
            ]}
          />
          <Quotes items={QUOTES} />
        </PhotoBeside>
      </Section>
      <RecruitBand
        title="Already placed? Teach the batch behind you."
        description="Set your own price and hours, and help students through the season you just finished."
        cta={{ label: "Become an expert", href: "/become-an-expert" }}
      />
      <Faqs title={FAQS.title} items={FAQS.items} />
      <SearchClosing
        title="Book one session and see if it helps."
        description="Search for the company you are preparing for, or the round that worries you."
        searchLabel="Company, skill or topic"
        reassurance={HERO.note}
      />
      <StickyCta cta={HERO.cta} />
    </div>
  );
}
