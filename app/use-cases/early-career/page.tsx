import type { Metadata } from "next";
import { Suspense } from "react";

import { BringList } from "@/components/marketing/BringList";
import { Closing } from "@/components/marketing/Closing";
import { Experts } from "@/components/marketing/Experts";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero, Stage } from "@/components/marketing/Hero";
import { MoreWays } from "@/components/marketing/MoreWays";
import { PALETTES } from "@/components/marketing/palettes";
import { RefundSlider } from "@/components/marketing/RefundSlider";
import { LEAD, Section } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { Trust } from "@/components/marketing/Trust";

import { OfferLetter } from "./_components/OfferLetter";
import { TalkPractice } from "./_components/TalkPractice";
import { BRING, CTA, FAQS } from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  alternates: { canonical: "/use-cases/early-career" },
  title: "Salary, Offers and Growth in Your First Years | Familiarise",
  description:
    "Read your offer letter with someone who has seen a few, and practise the appraisal talk before you have it. 1:1 video calls with experts you choose, priced in rupees.",
};

export default function EarlyCareerPage() {
  return (
    <Shell palette={PALETTES.petrol} cta={CTA}>
      <Hero
        title="You don’t have to work out the salary talk alone."
        subtitle="Before the appraisal or the offer call, talk it through 1:1 with someone who has been on a few of them. You choose who, and you see the price first."
        note="Cancel 24 hours ahead and you get all of it back."
        cta={CTA}
      />
      <Stage caption="An example offer. Tap a line to see what it means. General information, not tax or legal advice.">
        <OfferLetter />
      </Stage>
      <Section
        title="Say it out loud before you say it at work"
        intro="Most of us know what we want. It’s the first sentence that’s hard."
      >
        <TalkPractice />
      </Section>
      <Section title="Good things to bring to one call" tone="soft">
        <BringList items={BRING} />
      </Section>
      <Suspense fallback={null}>
        <Experts
          title="Find someone a few years ahead of you."
          intro="Background, price and session length are all on the profile before you book."
          tags={["Leadership", "Personal Branding", "Networking Skills"]}
          cta={{ label: "See all experts", href: "/explore/experts" }}
        />
      </Suspense>
      <Section
        title="It helps to ask someone outside the building"
        tone="soft"
        split
      >
        <p className={LEAD}>
          Your manager has a budget to keep. Your friends are guessing too. An
          expert here isn’t part of your company, so you can say the thing you’d
          never say in a one-to-one with your boss.
        </p>
      </Section>
      <Section title="If plans change, here’s what you get back" tone="deep">
        <RefundSlider />
      </Section>
      <Trust />
      <MoreWays
        title="If one call isn’t enough"
        flush
        items={[
          {
            title: "Mentorship",
            text: "The same expert over weeks, with a plan you both follow.",
            cta: { label: "See how mentorship works", href: "/mentorship" },
          },
          {
            title: "Classes",
            text: "Learn a skill on set dates, with a group.",
            cta: { label: "See how classes work", href: "/classes" },
          },
          {
            title: "Digital products",
            text: "Guides and templates made by experts, to keep.",
            cta: {
              label: "See how digital products work",
              href: "/digital-products",
            },
          },
        ]}
      />
      <Faqs items={FAQS} flush />
      <Closing
        title="You’ve done harder things than this conversation."
        description="It’s just easier the second time. Have the first one with us."
        cta={CTA}
      />
    </Shell>
  );
}
