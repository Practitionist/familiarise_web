import type { Metadata } from "next";
import { Suspense } from "react";

import { CheckList } from "@/components/marketing/CheckList";
import { Closing } from "@/components/marketing/Closing";
import { TextLink } from "@/components/marketing/CtaLink";
import { Experts } from "@/components/marketing/Experts";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero, Screen, Stage } from "@/components/marketing/Hero";
import { MoreWays } from "@/components/marketing/MoreWays";
import { PALETTES } from "@/components/marketing/palettes";
import { RefundSlider } from "@/components/marketing/RefundSlider";
import { LEAD, Section } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { Trust } from "@/components/marketing/Trust";

import { HourPlan } from "./_components/HourPlan";
import { ResumeQuestions } from "./_components/ResumeQuestions";
import { RoundPicker } from "./_components/RoundPicker";
import { SeasonPicker } from "./_components/SeasonPicker";
import { CHECKLIST, CTA, FAQS, ROUNDS } from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  alternates: { canonical: "/use-cases/college-students" },
  title: "Mock Interviews for College Students in India | Familiarise",
  description:
    "Practise your placement interview 1:1 on video with a verified expert you choose. Prices in rupees, and a full refund if you cancel 24 hours ahead.",
};

export default function CollegeStudentsPage() {
  return (
    <Shell palette={PALETTES.wine} cta={CTA}>
      <Hero
        title="Your first interview shouldn’t be the one that matters most."
        subtitle="Practise with someone kind enough to be honest. Book a 1:1 mock interview on video, with an expert you choose and a price you see up front."
        note="Plans change. Cancel 24 hours ahead and you get all of it back."
        cta={CTA}
      />
      <Stage
        photo="/images/marketing/table.webp"
        caption="The booking screen, with sample dates."
      >
        <Screen
          src="/images/marketing/booking-dialog.webp"
          alt="The Familiarise booking screen: a calendar of open days beside the times on offer"
          width={1680}
          height={1130}
          priority
        />
      </Stage>
      <Section title="Which round is on your mind?">
        <RoundPicker rounds={ROUNDS} />
      </Section>
      <ResumeQuestions />
      <Suspense fallback={null}>
        <Experts
          title="Find someone you’d be comfortable with."
          intro="Background, price and session length are all on the profile before you book."
          tags={[
            "Interview Prep",
            "DSA & Algorithms",
            "System Design",
            "Campus Placements",
          ]}
          cta={{ label: "See all experts", href: "/explore/experts" }}
        />
      </Suspense>
      <Section title="Wherever you are in the year, there’s a next step." flush>
        <SeasonPicker />
      </Section>
      <Section title="Start with everything that’s free." tone="soft" split>
        <p className={LEAD}>
          Practice problems, past questions and your seniors’ notes will take
          you a long way. When you’re ready to say your answers out loud to
          someone, we’re here for that part.
        </p>
      </Section>
      <Section
        title="An hour is more time than it sounds"
        intro="It’s your session, so tell your expert how you’d like to use it. If you’re not sure, this is a good place to start."
      >
        <HourPlan />
      </Section>
      <Section title="The night before, five small things" tone="soft" split>
        <CheckList items={CHECKLIST} />
      </Section>
      <Section title="If plans change, here’s what you get back" tone="deep">
        <RefundSlider />
      </Section>
      <Trust />
      <Section title="Not sure it’s a job you want?" tone="soft" split>
        <p className={LEAD}>
          GATE, CAT, a master’s abroad: they’re all good roads. It helps to talk
          to someone who took the one you’re thinking about.
        </p>
        <TextLink
          cta={{ label: "Find someone to ask", href: "/explore/experts" }}
          className="mt-6 inline-block"
        />
      </Section>
      <MoreWays
        title="If you’d like more than one conversation"
        items={[
          {
            title: "Mentorship",
            text: "The same expert over weeks, with a plan you both follow.",
            cta: {
              label: "See how mentorship works",
              href: "/mentorship",
            },
          },
          {
            title: "Classes",
            text: "A dated batch on one subject, with other people in it.",
            cta: {
              label: "See how classes work",
              href: "/classes",
            },
          },
          {
            title: "Webinars",
            text: "One live session on one topic.",
            cta: {
              label: "See how webinars work",
              href: "/webinars",
            },
          },
        ]}
      />
      <Faqs items={FAQS} flush />
      <Closing
        title="Nobody should have to figure it out alone."
        description="Some students have a cousin at the company or an alumni network to call. Familiarise is for everyone else."
        cta={CTA}
      />
    </Shell>
  );
}
