import type { Metadata } from "next";

import { TextLink } from "@/components/marketing/CtaLink";
import { Stage } from "@/components/marketing/Hero";
import { LEAD, Section, SUBHEADING } from "@/components/marketing/Section";
import { orgBillingOpen } from "@/lib/enterprise/availability";
import { cn } from "@/utils/tailwind";

import { BusinessPage, Rows } from "../_components/business";
import { SeatGrid } from "./_components/SeatGrid";

export const metadata: Metadata = {
  alternates: { canonical: "/enterprise/team-training" },
  title: "Team Training | Familiarise for Business",
  description:
    "Give each person on your team a seat. They choose an expert outside the company and talk one-to-one, and you decide who’s covered.",
};

const CHOICES = [
  {
    title: "Seats if…",
    text: "A set group is learning together, everyone should get the same access, and finance wants a number that doesn’t move.",
    className: "bg-page-soft text-page-deep",
  },
  {
    title: "A shared budget if…",
    text: "Some people will need a lot and others a little, and you’d rather not hold a seat for someone who isn’t using it.",
    cta: {
      label: "See corporate mentorship",
      href: "/enterprise/corporate-mentorship",
    },
    className: "bg-zinc-950 text-white",
  },
];

const STEPS = [
  {
    title: "Choose the seats",
    text: "How many people, what they’re working on, which sessions a seat covers, and for how long.",
  },
  {
    title: "Give people a seat",
    text: orgBillingOpen
      ? "Invite them to your organisation. Owners and managers assign them to the seat program."
      : "Invite them to your organisation. Once our team has verified you, owners and managers can assign them to a seat program.",
  },
  {
    title: "They book",
    text: orgBillingOpen
      ? "Each person picks an expert and a time. The program pays for covered sessions, not their card."
      : "Each person picks an expert and a time. Company payment opens soon, so for now they pay for their own sessions.",
  },
];

const FAQS = [
  {
    question: "What is a seat program?",
    answer: orgBillingOpen
      ? "Your company buys a set number of seats for a billing cycle. People with a seat book covered sessions without paying themselves. What a seat covers, and what happens past that, is set in your contract."
      : "Your company will be able to buy a set number of seats for a billing cycle, so people with a seat book covered sessions without paying themselves. Paying as a company opens soon.",
  },
  {
    question: "Who chooses the experts?",
    answer:
      "The people with seats do. They can book across the whole marketplace.",
  },
  {
    question: "How is this different from corporate mentorship?",
    answer:
      "A seat gives each assigned person the same access for the cycle. Corporate mentorship is one shared budget that people draw on as they book, which suits teams where some need much more than others.",
  },
];

export default function TeamTrainingPage() {
  return (
    <BusinessPage
      title="Everyone on the team gets someone to ask."
      subtitle="A seat for each person learning together. They choose an expert and talk one-to-one, and you decide who gets a seat."
      faqs={FAQS}
      closing={{
        title: "Who on your team needs a seat?",
        description:
          "Tell us how many people, what they’re working on and for how long.",
      }}
    >
      <Stage caption="An illustration.">
        <SeatGrid />
      </Stage>
      <Section title="Is a seat for everyone the right choice?">
        <div className="grid gap-5 md:grid-cols-2">
          {CHOICES.map((choice) => (
            <div
              key={choice.title}
              className={cn(
                "flex flex-col items-start gap-6 rounded-[28px] p-[clamp(1.625rem,4vw,3.5rem)]",
                choice.className,
              )}
            >
              <h3 className={SUBHEADING}>{choice.title}</h3>
              <p className={LEAD}>{choice.text}</p>
              {choice.cta && <TextLink cta={choice.cta} />}
            </div>
          ))}
        </div>
      </Section>
      <Section title="From seats to first booking" flush>
        <Rows items={STEPS} />
      </Section>
    </BusinessPage>
  );
}
