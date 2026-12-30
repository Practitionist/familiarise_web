import type { Metadata } from "next";

import { TextLink } from "@/components/marketing/CtaLink";
import { Stage } from "@/components/marketing/Hero";
import { LEAD, Section } from "@/components/marketing/Section";
import { orgBillingOpen } from "@/lib/enterprise/availability";

import { BusinessPage, Rows } from "../_components/business";
import { CreditPool } from "./_components/CreditPool";

export const metadata: Metadata = {
  alternates: { canonical: "/enterprise/corporate-mentorship" },
  title: "Corporate Mentorship | Familiarise for Business",
  description:
    "One shared budget your people draw on. Each of them chooses the expert outside the company who fits, and you set the limit.",
};

const REASONS = [
  {
    title: "A budget you can see",
    text: orgBillingOpen
      ? "Top up a wallet or pay by invoice. Each covered booking draws the balance down, so you know what’s left."
      : "You’ll be able to top up a wallet or pay by invoice, and watch each covered booking draw the balance down. Both open soon.",
  },
  {
    title: "Each person picks their own",
    text: "Career, technical depth, leading a team. People choose the expert who fits the work in front of them.",
  },
  {
    title: "You say who’s in",
    text: orgBillingOpen
      ? "Owners and managers assign people to the program. Only they can use its budget."
      : "Owners and managers will assign people to the program, and only they will be able to use its budget.",
  },
  {
    title: "No personal expense claims",
    text: orgBillingOpen
      ? "Invoices can be raised against a purchase order, for teams that can’t put learning on a personal card."
      : "Invoices against a purchase order are on the way, for teams that can’t put learning on a personal card. They open soon.",
  },
];

const FAQS = [
  {
    question: "What is a shared credit pool?",
    answer: orgBillingOpen
      ? "Your company puts in one budget for a cycle. The people you assign draw on it when they book. You control top-ups, who’s assigned and what happens at the limit."
      : "One budget for a cycle that the people you assign draw on when they book, with you in charge of top-ups, who’s assigned and what happens at the limit. Paying as a company opens soon.",
  },
  {
    question: "Can people choose their own mentors?",
    answer:
      "Yes. They pick experts from the marketplace to match their role and goals.",
  },
  {
    question: "How is this different from team training?",
    answer:
      "Here one budget is shared and used booking by booking. Team training gives each assigned person a seat with the same access. If some teams need much more than others, a shared budget is often the easier start.",
  },
];

export default function CorporateMentorshipPage() {
  return (
    <BusinessPage
      endsOnBand
      title="One budget. The right person for each of them."
      subtitle="Put a single amount aside for your team. Each person chooses an expert outside the company and talks to them one-to-one."
      faqs={FAQS}
      closing={{
        title: "What would your team ask first?",
        description:
          "Tell us how many people, what they work on and how often they might need someone.",
      }}
    >
      <Stage caption="An illustration, with sample prices.">
        <CreditPool />
      </Stage>
      <Section title="Why share a budget">
        <Rows items={REASONS} />
      </Section>
      <Section
        title="They choose the person. You choose the limit."
        tone="soft"
        split
      >
        <p className={LEAD}>
          People pick an expert for whatever they’re stuck on. You decide how
          much is in the budget, who can use it and what happens when it runs
          out. What they talk about stays between them and their expert.
        </p>
        <TextLink
          cta={{ label: "See how funding works", href: "/enterprise/funding" }}
          className="mt-6 inline-block"
        />
      </Section>
    </BusinessPage>
  );
}
