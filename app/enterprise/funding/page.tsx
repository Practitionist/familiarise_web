import type { Metadata } from "next";

import { Stage } from "@/components/marketing/Hero";
import { Section } from "@/components/marketing/Section";
import { orgBillingOpen } from "@/lib/enterprise/availability";

import { BusinessPage, Rows } from "../_components/business";
import { FundingBuilder } from "./_components/FundingBuilder";

export const metadata: Metadata = {
  alternates: { canonical: "/enterprise/funding" },
  title: "How Funding Works | Familiarise for Business",
  description:
    "Seats or a shared credit pool, four ways to pay, and your own rule for what happens at the limit.",
};

const soon = orgBillingOpen ? "" : " Opens soon.";

const WAYS_TO_PAY = [
  {
    title: "Prepaid wallet",
    text: `Top up once. Each covered booking comes out of the wallet when it’s made, so the balance always shows what’s left.${soon}`,
  },
  {
    title: "Monthly invoice",
    text: `Bookings add up through the month into one invoice, with a purchase order if your procurement team needs one.${soon}`,
  },
  {
    title: "Prepaid licence",
    text: `A contract paid up front. Covered bookings cost the person nothing and take nothing further from you.${soon}`,
  },
  {
    title: "People pay, you track",
    text: "People pay by card as usual, while your organisation tags the bookings and tracks them against an allowance.",
  },
];

const FAQS = [
  {
    question: "Who pays when someone books?",
    answer: `${orgBillingOpen ? "" : "Company payments open soon. Once they do: "}It depends on how the program is funded: your prepaid wallet, your monthly invoice or a prepaid licence. The person sees a covered booking instead of a card payment. A program can also leave them paying for themselves while you track the spend.`,
  },
  {
    question: "What happens when a program goes past its allowance?",
    answer: `You choose for each program: stop further bookings, charge the extra to the company (with an optional surcharge${orgBillingOpen ? ", plus GST" : ""}), or have the person pay it.`,
  },
  {
    question: "Can we require a purchase order?",
    answer: `${orgBillingOpen ? "Yes." : "Yes, once company billing opens."} When a purchase order is required, a contract can’t be signed and an invoice isn’t issued without an active one.`,
  },
  ...(orgBillingOpen
    ? [
        {
          question: "Do we get GST invoices?",
          answer:
            "Yes. Company billing produces GST invoices. E-invoices (IRN) are handled case by case, so tell us if your finance team needs them.",
        },
      ]
    : []),
  {
    question: "Is there a price list?",
    answer:
      "Not yet. Terms are agreed with our team, based on how many people, what they work on and how you’d like to pay.",
  },
];

export default function EnterpriseFundingPage() {
  return (
    <BusinessPage
      title="Decide who pays, and where it stops."
      subtitle="Choose how a program is shared, how it’s paid for and what happens when your people reach the limit."
      faqs={FAQS}
      closing={{
        title: "Not sure which mix fits?",
        description:
          "Tell us who should be able to book and how finance likes to pay.",
      }}
    >
      <Stage caption="An illustration. Your terms are agreed with our team.">
        <FundingBuilder />
      </Stage>
      <Section
        title="Four ways to pay"
        intro="Each program uses one. Different programs in the same organisation can use different ones."
      >
        <Rows items={WAYS_TO_PAY} />
      </Section>
    </BusinessPage>
  );
}
