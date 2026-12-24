import type { Metadata } from "next";
import { Suspense } from "react";

import { ClosingCta } from "@/components/marketing/ClosingCta";
import { ExpertStrip } from "@/components/marketing/ExpertStrip";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero } from "@/components/marketing/Hero";
import { Cards, Quotes, Section, Steps } from "@/components/marketing/Section";
import { StickyCta } from "@/components/marketing/StickyCta";

import {
  BOOKING,
  CLOSING,
  FAQS,
  HERO,
  OTHER_GOALS,
  QUOTES,
  SEASON,
  SESSIONS,
} from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  title: "Career Guidance for College Students in India | Familiarise",
  description:
    "Placement season, off-campus hunting, and the job-vs-GATE-vs-CAT-vs-GRE fork — talk 1:1 with people who have already run them. Rupee pricing on the profile, full refund 24 hours ahead.",
};

export default function CollegeStudentsPage() {
  return (
    <div className="w-full pb-24 md:pb-0">
      <Hero data={HERO} />
      <Suspense fallback={null}>
        <ExpertStrip />
      </Suspense>
      <Section title="What to book">
        <Cards items={SESSIONS} />
      </Section>
      <Section
        title="The placement year"
        intro="Calendars differ by college. Treat this as the shape of the season."
        muted
      >
        <Steps items={SEASON} />
      </Section>
      <Section title="How booking and refunds work">
        <Cards items={BOOKING} />
      </Section>
      <Quotes items={QUOTES} />
      <Faqs items={FAQS} />
      <Section title="Other goals" muted>
        <Cards items={OTHER_GOALS} />
      </Section>
      <ClosingCta data={CLOSING} />
      <StickyCta cta={HERO.primaryCta} />
    </div>
  );
}
