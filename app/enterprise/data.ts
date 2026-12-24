import type { ClosingData } from "@/components/marketing/ClosingCta";
import type { HeroData } from "@/components/marketing/Hero";
import type { Card, Faq, Quote } from "@/components/marketing/types";
import { hostOrgsOpen, orgBillingOpen } from "@/lib/enterprise/availability";

const DEMO = { label: "Book a demo", href: "/enterprise/demo" };

export const HERO: HeroData = {
  eyebrow: "Familiarise for business",
  titleLead: "Expert access for your",
  titleAccent: "whole organisation.",
  subtitle: "Fund expert sessions for your people. They choose who to book.",
  status: orgBillingOpen ? undefined : "Organisation billing opens soon",
  primaryCta: DEMO,
  secondaryCta: {
    label: "Browse organisations",
    href: "/explore/enterprise/organisations",
  },
  assurances: ["Licensed seats or shared credits", "Built for INR"],
};

export const PLANS: {
  columns: [string, string];
  rows: { label: string; values: [string, string] }[];
} = {
  columns: ["Team training", "Corporate mentorship"],
  rows: [
    {
      label: "You buy",
      values: ["Licensed seats at a flat fee", "A shared pool of credit"],
    },
    {
      label: "Your people",
      values: [
        "Each assigned learner has a seat",
        "Draw on the pool as they book",
      ],
    },
    {
      label: "Fits when",
      values: [
        "A whole team needs it for a cycle",
        "Demand is uneven across roles",
      ],
    },
  ],
};

export const STEPS: Card[] = [
  {
    title: "Tell us the shape",
    description:
      "Headcount, subjects, and whether seats or credits fit better.",
  },
  {
    title: "We set up your organisation",
    description:
      "Owners and managers get a workspace; learners are assigned to your program.",
  },
  {
    title: "Your people book",
    description: orgBillingOpen
      ? "Staff book as usual, and the program pays instead of their card."
      : "Staff book as usual. Once organisation billing opens, the program pays.",
  },
];

export const MORE: Card[] = [
  {
    title: "Team training",
    description: "Licensed seats for a defined group.",
    href: "/enterprise/team-training",
  },
  {
    title: "Corporate mentorship",
    description: "A shared budget for 1:1 sessions.",
    href: "/enterprise/corporate-mentorship",
  },
  {
    title: "Funding",
    description: "Wallet, invoice and purchase orders.",
    href: "/enterprise/funding",
  },
  {
    title: "Institutions",
    description: "For colleges and training providers.",
    href: "/enterprise/institutions",
  },
  {
    title: "Security",
    description: "Sign-in, roles and data handling.",
    href: "/enterprise/security",
  },
  ...(hostOrgsOpen
    ? [
        {
          title: "Expert networks",
          description: "Organisations that host their own experts.",
          href: "/explore/enterprise/organisations?type=EXPERT_NETWORK",
        },
      ]
    : []),
];

export const FAQS: Faq[] = [
  {
    question: "Who is this for?",
    answer:
      "Indian organisations that want to sponsor learning for their own people: startups, mid-sized companies and training firms.",
  },
  {
    question: "How does billing work?",
    answer:
      (orgBillingOpen
        ? "Fund programs with a prepaid wallet, invoice terms with purchase orders, or licensed seats under a contract."
        : "Organisation billing opens soon, with a prepaid wallet, invoice terms with purchase orders, and licensed seats under a contract. Until then, members pay for their own bookings.") +
      " Pricing is set with our team for your group size.",
  },
  {
    question: "Which experts can our people book?",
    answer: "Sponsor programs fund bookings across the open marketplace.",
  },
  {
    question: "Is GST invoicing supported?",
    answer: orgBillingOpen
      ? "Yes, on domestic INR contracts. E-invoicing for larger turnovers is handled during onboarding."
      : "Not yet. Organisation invoices with GST open together with organisation billing.",
  },
];

export const CLOSING: ClosingData = {
  title: "Be a founding organisation",
  description:
    "We are setting up our first organisations by hand. Tell us about your team and help shape how this works.",
  primaryCta: DEMO,
  secondaryCta: { label: "See the experts", href: "/explore/experts" },
};

export const QUOTES: Quote[] = [];
