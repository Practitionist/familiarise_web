import type { Faq } from "@/components/marketing/types";

export const CTA = {
  label: "Browse classes",
  href: "/explore/programs?tab=class",
};

export const PRICE_PER_SESSION = 1000;

/** The example class drawn on the page; it is not a listing. */
export const SESSIONS = [
  { date: "4 Jan", topic: "Who are you writing for?" },
  { date: "11 Jan", topic: "The first sentence" },
  { date: "18 Jan", topic: "Cutting" },
  { date: "25 Jan", topic: "Structure" },
  { date: "1 Feb", topic: "Examples" },
  { date: "8 Feb", topic: "Voice" },
  { date: "15 Feb", topic: "Editing each other" },
  { date: "22 Feb", topic: "The final piece" },
];

export const REMEDIES = [
  {
    title: "Your teacher misses a session",
    text: "They have 14 days to hold a make-up. If they don’t, you get that session’s share of the price back.",
  },
  {
    title: "The class is cancelled",
    text: "Every session not yet held is refunded in full.",
  },
  {
    title: "You change your mind",
    text: "Each session still to come follows the notice scale: all of it with 24 hours’ notice, half until 2 hours before, and nothing after that.",
  },
];

export const FAQS: Faq[] = [
  {
    question: "How big are classes?",
    answer: "The teacher sets the limit, and you can see it before you join.",
  },
  {
    question: "Will it be recorded?",
    answer: "Only if the teacher turns recording on. The class page tells you.",
  },
  {
    question: "Class, webinar or mentorship?",
    answer:
      "A class is a course with a group. A webinar is one session. Mentorship is just you and your expert.",
  },
];
