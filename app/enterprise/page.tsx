import type { Metadata } from "next";
import { Suspense } from "react";

import { ClosingCta } from "@/components/marketing/ClosingCta";
import { ExpertStrip } from "@/components/marketing/ExpertStrip";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero } from "@/components/marketing/Hero";
import {
  Cards,
  CompareTable,
  Quotes,
  Section,
  Steps,
} from "@/components/marketing/Section";
import { StickyCta } from "@/components/marketing/StickyCta";

import { CLOSING, FAQS, HERO, MORE, PLANS, QUOTES, STEPS } from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  title: "Familiarise for Enterprise | Team training & sponsored mentorship",
  description:
    "Sponsor expert sessions for your people with licensed-seat training or credit-pool mentorship, built for Indian organisations on Familiarise.",
};

export default function EnterpriseLandingPage() {
  return (
    <div className="w-full pb-24 md:pb-0">
      <Hero data={HERO} />
      <Section title="Two ways to sponsor">
        <CompareTable columns={PLANS.columns} rows={PLANS.rows} />
      </Section>
      <Section title="How it starts" muted>
        <Steps items={STEPS} />
      </Section>
      <Suspense fallback={null}>
        <ExpertStrip />
      </Suspense>
      <Section title="Look closer">
        <Cards items={MORE} />
      </Section>
      <Quotes items={QUOTES} />
      <Faqs items={FAQS} />
      <ClosingCta data={CLOSING} />
      <StickyCta cta={HERO.primaryCta} />
    </div>
  );
}
