import type { Cta, Faq } from "@/components/marketing/types";

export const CTA: Cta = {
  label: "Find your person",
  href: "/explore/experts",
};

export const BRING = [
  "An offer you have to answer by Friday",
  "A resume that isn’t getting replies",
  "A choice between two good options",
  "A plan you’d like someone to poke at",
  "A skill you’re stuck on",
  "A question you’re embarrassed to ask at work",
];

export const FAQS: Faq[] = [
  {
    question: "What if they don’t show up?",
    answer:
      "You get a full refund once it’s confirmed, usually after a 48-hour check.",
  },
  {
    question: "Can I move the call?",
    answer:
      "Yes, up to twice. If it’s less than 24 hours away, your expert has to agree to the new time.",
  },
  {
    question: "Can I book the same person again?",
    answer:
      "Yes. If you’d like to keep going, ask whether they offer mentorship.",
  },
];
