import type { HeroData } from "@/components/marketing/Hero";
import type { ClosingData } from "@/components/marketing/ClosingCta";
import type { Card, Faq, Quote } from "@/components/marketing/types";
import { CONSULTATION_HOST_NO_SHOW_ANSWER } from "@/lib/support/session-outcome-copy";

export const HERO: HeroData = {
  eyebrow: "For students in India",
  titleLead: "Placement season is a calendar.",
  titleAccent: "Not a lottery.",
  subtitle:
    "Talk 1:1 with people who have sat on the other side of the table. One call, one price, in rupees.",
  primaryCta: { label: "Find an expert", href: "/explore/experts" },
  secondaryCta: {
    label: "Interview prep",
    href: "/explore/experts?search=Interview+Prep",
  },
  assurances: ["Full refund 24 hours ahead", "No cohort fee, no lock-in"],
};

export const SESSIONS: Card[] = [
  {
    title: "Resume review",
    description:
      "Attach your resume to the booking and spend the call on what to change.",
  },
  {
    title: "A mock round",
    description:
      "DSA, system design, case, guesstimate or HR, in the format you will face.",
  },
  {
    title: "Campus-list strategy",
    description: "Which drives to sit, which to skip, and where to start.",
  },
  {
    title: "Job or higher studies",
    description:
      "Talk to someone who chose GATE, CAT, GRE, UPSC or a job, before the forms close.",
  },
];

export const SEASON: Card[] = [
  {
    title: "Pre-final year",
    description:
      "The summer internship is the shortest route to a pre-placement offer. Plan for its shortlist a year early.",
  },
  {
    title: "Before the season opens",
    description:
      "Read your placement cell's rulebook: eligibility, dream-offer rules, and when accepting one offer ends your season.",
  },
  {
    title: "Run-up to the drives",
    description:
      "Rewrite the resume around outcomes and finish one project you can defend.",
  },
  {
    title: "Drive season",
    description:
      "Formats differ by company and role. Practise the round you will actually sit.",
  },
  {
    title: "After the campus route",
    description:
      "Off-campus runs on referrals, timing and volume. It is how many people get in.",
  },
];

export const BOOKING: Card[] = [
  {
    title: "Pick a person",
    description:
      "Price, session length and reviews are on the profile before you book.",
  },
  {
    title: "Pay in rupees",
    description:
      "UPI, card or net banking. The cancellation terms are recorded against your booking.",
  },
  {
    title: "Change your mind",
    description:
      "Cancel 24 hours ahead for a full refund. If your expert cancels, you are refunded in full at any time.",
  },
];

export const FAQS: Faq[] = [
  {
    question: "How much does a session cost?",
    answer:
      "Each expert sets their own price, shown on their profile in rupees. There is no separate booking fee, and any GST that applies is shown before you pay.",
  },
  {
    question: "I'm from a tier-2 or tier-3 college. Is this for me?",
    answer:
      "Yes. Your college controls on-campus hiring; off-campus is the part you control. Here you choose an expert by what they have done, not by which campus they visit.",
  },
  {
    question: "Are the experts verified?",
    answer:
      "Experts submit identity and credential documents, and our staff review them before a profile is marked Verified. Only someone who has completed a session can leave a review.",
  },
  {
    question: "Can I reschedule if a drive clashes?",
    answer:
      "Yes. With more than 24 hours to go you can move it yourself. Closer than that, a one-to-one session can still move if your expert agrees. Each side can move a session twice.",
  },
  {
    question: "What if the expert doesn't turn up?",
    answer: CONSULTATION_HOST_NO_SHOW_ANSWER,
  },
];

export const OTHER_GOALS: Card[] = [
  {
    title: "Early career",
    description: "Your first offer, appraisal or switch.",
    href: "/use-cases/early-career",
  },
  {
    title: "Career switch",
    description: "Test a new field before you leave the old one.",
    href: "/use-cases/career-switchers",
  },
  {
    title: "Mentorship",
    description: "The same person over weeks or months.",
    href: "/use-cases/mentorship",
  },
];

export const CLOSING: ClosingData = {
  title: "Be one of our first students",
  description:
    "We are new. Book one session, tell us what worked, and help shape what comes next. Know a field well? Teach the batch behind you.",
  primaryCta: { label: "Find an expert", href: "/explore/experts" },
  secondaryCta: { label: "Become an expert", href: "/become-an-expert" },
};

export const QUOTES: Quote[] = [];
