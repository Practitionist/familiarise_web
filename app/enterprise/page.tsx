import type { Metadata } from "next";

import { TextLink } from "@/components/marketing/CtaLink";
import { Stage } from "@/components/marketing/Hero";
import { LEAD, Section, SUBHEADING } from "@/components/marketing/Section";
import { orgBillingOpen } from "@/lib/enterprise/availability";
import { cn } from "@/utils/tailwind";

import { BusinessPage, Rows } from "./_components/business";
import { TwoViews } from "./_components/TwoViews";

export const metadata: Metadata = {
  alternates: { canonical: "/enterprise" },
  title: "Familiarise for Business | Expert Sessions for Your Team",
  description:
    "Your people choose an expert outside the company and talk one-to-one. You decide who’s covered and how much there is to spend.",
};

const WAYS = [
  {
    title: "Everyone gets a seat",
    text: "Team training. A fixed number of seats for a group that’s learning together.",
    cta: { label: "See team training", href: "/enterprise/team-training" },
    className: "bg-page-soft text-page-deep",
  },
  {
    title: "Share one budget",
    text: "Corporate mentorship. A pool of credits people draw on when they need someone.",
    cta: {
      label: "See corporate mentorship",
      href: "/enterprise/corporate-mentorship",
    },
    className: "bg-zinc-950 text-white",
  },
];

const SETUP = [
  {
    title: "Bring people in",
    text: "Create your organisation and invite your first teammates by email. Single sign-on with your own domain opens once our team has verified you.",
  },
  {
    title: "Decide who’s covered",
    text: "Make a program and assign people to it. Only they can use its budget.",
  },
  {
    title: "Pay in a way finance likes",
    text: orgBillingOpen
      ? "A prepaid wallet, or invoices against a purchase order."
      : "A prepaid wallet, or invoices against a purchase order. Both open soon.",
  },
];

const FAQS = [
  {
    question: "Can we start now?",
    answer: orgBillingOpen
      ? "Yes. Create your organisation, invite your first teammates, and talk to us about the program that fits."
      : "You can create your organisation and invite your first teammates today. Programs open after our team verifies you, and paying as a company opens soon.",
  },
  {
    question: "What does it cost?",
    answer:
      "It depends on seats, credits and how you’d like to pay. Tell us about your team and we’ll work it out together.",
  },
  {
    question: "What will we see about our people’s sessions?",
    answer:
      "Who booked, with whom and when. For classes and webinars you cover, you also see who attended. You won’t see what anyone talked about.",
  },
  {
    question: "We’re a college, not a company.",
    answer:
      "There’s a page for institutions, about covering a batch of students.",
  },
];

export default function EnterpriseLandingPage() {
  return (
    <BusinessPage
      title="Give your team someone to ask."
      subtitle="Your people choose an expert outside the company and talk one-to-one. You decide who’s covered and how much there is to spend."
      faqs={FAQS}
      closing={{
        title: "The best answer might be outside the building.",
        description:
          "Tell us about your team, and what they keep getting stuck on.",
      }}
    >
      <Stage
        caption={
          orgBillingOpen
            ? "An illustration, with sample numbers."
            : "An illustration of how it will look once company billing opens."
        }
      >
        <TwoViews />
      </Stage>
      <Section title="Two ways to cover people">
        <div className="grid gap-5 md:grid-cols-2">
          {WAYS.map((way) => (
            <div
              key={way.title}
              className={cn(
                "flex min-h-[20rem] flex-col items-start justify-between gap-6 rounded-[28px] p-[clamp(1.625rem,4vw,3.5rem)]",
                way.className,
              )}
            >
              <h3 className={SUBHEADING}>{way.title}</h3>
              <p className={LEAD}>{way.text}</p>
              <TextLink cta={way.cta} />
            </div>
          ))}
        </div>
      </Section>
      <Section title="What people talk about stays theirs" tone="soft" split>
        <p className={LEAD}>
          People are more honest with someone outside the company. You see that
          a session was booked, with whom and when. What they talk about stays
          between them and their expert, and nobody is recorded without saying
          yes.
        </p>
        <TextLink
          cta={{
            label: "Read about security and privacy",
            href: "/enterprise/security",
          }}
          className="mt-6 inline-block"
        />
      </Section>
      <Section title="What you can set up">
        <Rows items={SETUP} />
      </Section>
    </BusinessPage>
  );
}
