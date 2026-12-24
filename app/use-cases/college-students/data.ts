import type { Faq } from "@/components/marketing/types";

const byTag = (tag: string) =>
  `/explore/experts?tags=${encodeURIComponent(tag)}`;
const PRACTICE = byTag("Interview Prep");

export const CTA = { label: "Find someone to practise with", href: PRACTICE };

export interface Round {
  name: string;
  question: string;
  answer: string;
  followUp: string;
  note: string;
  cta: { label: string; href: string };
}

export const ROUNDS: Round[] = [
  {
    name: "DSA",
    question: "That works. Can you do it without the extra array?",
    answer: "Um. Give me a second.",
    followUp: "Sure. Tell me what you’re thinking.",
    note: "Listen to yourself say it once. The second time is always easier.",
    cta: {
      label: "Practise DSA out loud",
      href: byTag("DSA & Algorithms"),
    },
  },
  {
    name: "Your project",
    question: "Why did you pick MongoDB for this?",
    answer: "I’d used it before, so I knew I could finish.",
    followUp: "And what breaks at ten thousand users?",
    note: "You know this project better than anyone. It’s good to hear the questions first.",
    cta: { label: "Talk through your project", href: PRACTICE },
  },
  {
    name: "System design",
    question: "Design a food delivery app.",
    answer: "So, we’ll need a database…",
    followUp: "Hold on. How many orders a minute?",
    note: "It’s fine to ask before you draw. Good interviewers want you to.",
    cta: { label: "Practise system design", href: byTag("System Design") },
  },
  {
    name: "Case",
    question: "How many autos are there in Pune?",
    answer: "Can I think out loud?",
    followUp: "Please do.",
    note: "Nobody knows the real number. They want to hear how you think.",
    cta: { label: "Practise a case", href: PRACTICE },
  },
  {
    name: "HR",
    question: "So, why us?",
    answer: "Honestly? I use your app every day.",
    followUp: "Nice. What would you change about it?",
    note: "You don’t need a perfect answer. You need a true one.",
    cta: { label: "Practise the HR round", href: PRACTICE },
  },
];

/** `lead` and `rest` sit either side of the words an interviewer would pick on. */
export const RESUME_LINES = [
  {
    lead: "Built a ",
    picked: "scalable",
    rest: " e-commerce site using the MERN stack",
    question: "Scalable to how many users? Did you test it?",
  },
  {
    lead: "Improved page performance by ",
    picked: "40%",
    rest: "",
    question: "40% of what? How did you measure it?",
  },
  {
    lead: "",
    picked: "Led a team",
    rest: " of four for the college tech fest",
    question: "Tell me about the day someone disagreed with you.",
  },
  {
    lead: "",
    picked: "Familiar with",
    rest: " Java, Python, C++, Go and Rust",
    question: "Which one would you like to write code in right now?",
  },
];

export const RESUME_CTA = {
  label: "Find a resume reviewer",
  href: "/explore/experts?search=resume",
};

export const SEASON = [
  {
    stage: "Pre-final year",
    title: "Get your resume seen early.",
    text: "Internship season comes first, and a pre-placement offer can settle things a year ahead.",
    cta: RESUME_CTA,
  },
  {
    stage: "Summer",
    title: "Finish one project you’re proud of.",
    text: "One you understand end to end is worth more than four you followed along with.",
    cta: { label: "Talk through your project", href: PRACTICE },
  },
  {
    stage: "Before drives open",
    title: "Get to know the rules.",
    text: "Cutoffs, backlogs, dream offers. Your placement cell can tell you which ones apply to you.",
    cta: { label: "Plan it with someone", href: "/explore/experts" },
  },
  {
    stage: "Drive season",
    title: "Just practise the next round.",
    text: "You don’t have to be ready for everything. Only for the one in front of you.",
    cta: { label: "Book a mock interview", href: PRACTICE },
  },
  {
    stage: "After campus",
    title: "Your timeline isn’t over.",
    text: "Plenty of people start off campus. Ask someone who did how they went about it.",
    cta: { label: "Find someone to ask", href: "/explore/experts" },
  },
];

export const HOUR = [
  {
    minutes: 5,
    title: "Settle in",
    text: "Tell them the company, the role, and how you’re feeling.",
  },
  {
    minutes: 30,
    title: "Do the round",
    text: "All the way through, just like the day itself.",
  },
  {
    minutes: 15,
    title: "Talk it over",
    text: "What went well, and where you got stuck.",
  },
  {
    minutes: 10,
    title: "Choose two things",
    text: "Small enough to fix before the real one.",
  },
];

export const CHECKLIST = [
  "Upload your resume to the booking’s Documents page. It opens once you’re confirmed.",
  "Send your expert a message with the company and the role.",
  "Note the two questions you’re most nervous about. Those are the ones to practise.",
  "Charge your laptop, so you can share your screen.",
  "Sleep. The room opens 15 minutes early, so there’s no rush.",
];

export const FAQS: Faq[] = [
  {
    question: "I’m from a tier-3 college. Is this for me?",
    answer:
      "Very much so. Your college decides who visits campus. It doesn’t decide who you can talk to.",
  },
  {
    question: "Will this get me placed?",
    answer:
      "We can’t promise that, and nobody honestly can. We can help you feel ready when the day comes.",
  },
  {
    question: "What does it cost?",
    answer:
      "Each expert sets their own price. It’s in rupees on their profile, there’s no booking fee, and you see the total before you pay.",
  },
  {
    question: "Is my slot confirmed right away?",
    answer:
      "If your expert takes instant bookings, yes, as soon as you pay. Others approve requests first, and you only pay after they say yes.",
  },
  {
    question: "My drive got moved. Can I reschedule?",
    answer:
      "Yes, up to twice. If it’s less than 24 hours away, your expert has to agree to the new time.",
  },
];
