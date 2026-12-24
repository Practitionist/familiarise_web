import type { Cta, Faq } from "@/components/marketing/types";

export const CTA: Cta = { label: "Find a mentor", href: "/explore/experts" };

export const WEEKS = [
  {
    title: "Say where you are and where you’d like to be.",
    text: "Your mentor can only help with the real version.",
  },
  {
    title: "Agree on the plan.",
    text: "Small steps, in an order that makes sense for you.",
  },
  {
    title: "Do the first small thing.",
    text: "Then tell someone who asked how it went.",
  },
  {
    title: "Look at what’s working.",
    text: "It’s early enough to change direction.",
  },
  {
    title: "Keep going.",
    text: "This is the quiet middle, where having someone helps most.",
  },
  { title: "Halfway.", text: "Look back at week one. You’ve moved." },
  {
    title: "Try the harder thing.",
    text: "You have someone to talk it over with.",
  },
  {
    title: "Get stuck, probably.",
    text: "It’s normal. Bring it to the session.",
  },
  { title: "Go again.", text: "Second attempts are what the plan is for." },
  {
    title: "Practise the real one.",
    text: "The interview, the pitch, the conversation.",
  },
  { title: "Loose ends.", text: "What’s left, and what can wait?" },
  {
    title: "Decide what’s next.",
    text: "Carry on together, or carry on by yourself.",
  },
];

export const BENDS = [
  {
    figure: "2 sessions",
    text: "is the most you can send back into your plan, with 24 hours’ notice. Each one adds a week.",
  },
  {
    figure: "48 hours",
    text: "If your mentor hasn’t scheduled any session within 48 hours of paying, you’re refunded in full automatically.",
  },
  {
    figure: "Any time",
    text: "is when you can stop. Unscheduled sessions are refunded in full. Scheduled ones: all with 24 hours’ notice, half until 2 hours before.",
  },
];

export const MENTORSHIP_FITS = [
  "your goal will take months, not an afternoon",
  "you do better when someone’s expecting you",
  "you want them to know the whole story",
];

export const ONE_CALL_FITS = [
  "you have one decision to make",
  "you want a second opinion",
  "you’re not sure yet who you click with",
];

export const FAQS: Faq[] = [
  {
    question: "How do I find a mentor?",
    answer:
      "Open an expert’s profile. If they offer mentorship, you’ll see it in the booking panel.",
  },
  {
    question: "Can we talk between sessions?",
    answer: "Yes. You and your mentor have a chat for the whole plan.",
  },
  {
    question: "What if my mentor misses a session?",
    answer:
      "It goes back into your plan. If you still haven’t used it when the plan ends, it’s refunded.",
  },
];
