import type { Metadata } from "next";

import { TextLink } from "@/components/marketing/CtaLink";
import { Stage } from "@/components/marketing/Hero";
import { LEAD, Section } from "@/components/marketing/Section";
import { hostOrgsOpen, orgBillingOpen } from "@/lib/enterprise/availability";

import { BusinessPage, Rows } from "../_components/business";
import { TermPlanner } from "./_components/TermPlanner";

export const metadata: Metadata = {
  alternates: { canonical: "/enterprise/institutions" },
  title: "For Colleges and Institutions | Familiarise for Business",
  description:
    "Give a batch of students someone to call before the interview. They choose an expert and talk one-to-one, and your college decides who’s covered.",
};

const STEPS = [
  {
    title: "Agree the program",
    text: orgBillingOpen
      ? "How many students, which sessions are covered and how you’ll pay: wallet or invoice."
      : "How many students, which sessions are covered and how you’d like to pay. Paying as an institution, by wallet or invoice, opens soon.",
  },
  {
    title: "Verify your college",
    text: "Confirm your email domain and billing details. Our team verifies you before programs open.",
  },
  {
    title: "Invite the batch",
    text: "Invite students by email, or turn on single sign-on. Owners and managers assign them to the program.",
  },
  {
    title: "Students book",
    text: orgBillingOpen
      ? "The program pays for covered bookings, and you see what was booked."
      : "Covered bookings will be paid by the program once billing opens. Until then, students pay for their own.",
  },
];

const FAQS = [
  {
    question: "Can a college pay for its students’ sessions?",
    answer:
      (orgBillingOpen ? "Yes. " : "Soon, when company billing opens. ") +
      "The college is the sponsoring organisation, students are its members, and a program pays for covered bookings instead of the student.",
  },
  {
    question: "How do we confirm who’s a student?",
    answer:
      "Your organisation verifies its email domain. Students join by email invitation, or through single sign-on if you turn it on. A booking is covered only for students assigned to a program.",
  },
  {
    question: "Can students choose their own expert?",
    answer: "Yes. They can book any expert on the marketplace.",
  },
  ...(hostOrgsOpen
    ? [
        {
          question: "Can our faculty or alumni be the experts?",
          answer:
            "Yes. An institution can also list its own experts and plans on the Colleges and academies page.",
        },
      ]
    : []),
];

export default function EnterpriseInstitutionsPage() {
  return (
    <BusinessPage
      endsOnBand
      title="Give every student someone to call before the interview."
      subtitle="Your students choose an expert and talk one-to-one. Your college decides who’s covered and how much there is to spend."
      cta={{
        label: "Talk to us",
        href: "/enterprise/demo?useCase=institution",
      }}
      faqs={FAQS}
      closing={{
        title: "Planning the next placement season?",
        description:
          "Tell us how big the batch is and where students keep getting stuck.",
      }}
    >
      <Stage caption="An illustration.">
        <TermPlanner />
      </Stage>
      <Section title="From a first chat to the first booking">
        <Rows items={STEPS} />
      </Section>
      <Section title="What it’s like for a student" tone="soft" split>
        <p className={LEAD}>
          They pick an expert, choose a time and talk one-to-one. What they talk
          about stays between them and their expert.
        </p>
        <TextLink
          cta={{
            label: "See what students get",
            href: "/use-cases/college-students",
          }}
          className="mt-6 inline-block"
        />
      </Section>
    </BusinessPage>
  );
}
