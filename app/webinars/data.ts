import type { Faq } from "@/components/marketing/types";

export const CTA = {
  label: "See what’s coming up",
  href: "/explore/programs?tab=webinar",
};

/** Sample questions for the illustration of the live room. */
export const QUESTIONS = [
  { text: "How do you choose what to learn next?", votes: 14 },
  { text: "Is it too late to start at 27?", votes: 11 },
  { text: "What did you get wrong early on?", votes: 9 },
  { text: "How much maths do I really need?", votes: 4 },
];

export const WAYS = [
  {
    title: "Just listen",
    text: "Your camera and microphone stay off. Nobody will call on you.",
    className: "bg-page-soft",
  },
  {
    title: "Ask",
    text: "Type a question. Others can vote it up, and the host can put it on screen.",
    className: "bg-[#ff5fa8] text-[#1b061d]",
  },
  {
    title: "Come on stage",
    text: "Raise your hand. If the host brings you up, you can speak to everyone.",
    className: "bg-page-deep text-white",
  },
];

export const FAQS: Faq[] = [
  {
    question: "Do I need to install anything?",
    answer: "No. It runs in your browser, on a laptop or a phone.",
  },
  {
    question: "What if it’s full?",
    answer:
      "Where the host has turned on a waitlist, we’ll tell you if a place opens.",
  },
  {
    question: "I’d like to go deeper afterwards.",
    answer:
      "Open the host’s profile to see if they offer one-to-one calls, classes or mentorship.",
  },
];
