import type { Faq } from "@/components/marketing/types";

export const CTA = {
  label: "Find someone who’s done it",
  href: `/explore/experts?tags=${encodeURIComponent("Career Switching")}`,
};

export const ROUTES = [
  {
    name: "Services to product",
    keep: "Client deadlines, large codebases, and explaining things to people in a hurry.",
    learn:
      "Interview rounds you’ve never had to sit, and a CV that shows your work instead of your client’s.",
    ask: "Which round nearly stopped you, and how did you get past it?",
  },
  {
    name: "Manual testing to automation",
    keep: "Knowing how things break. That’s the hard part to teach.",
    learn:
      "One programming language done properly, and a small project that proves it.",
    ask: "What did you show them before you had the title?",
  },
  {
    name: "Support to development",
    keep: "You already know the system’s bad days better than the people who wrote it.",
    learn:
      "Shipping code with your name on it, and telling the support years as depth.",
    ask: "How did you get your first piece of real code to write?",
  },
  {
    name: "Engineering to product",
    keep: "Knowing what’s hard to build, and engineers who trust you.",
    learn:
      "Showing decisions, not only delivery. Many people move inside their company first.",
    ask: "What convinced them you were ready?",
  },
  {
    name: "Engineering to data and ML",
    keep: "Clean code, pipelines, and patience with messy inputs.",
    learn: "Projects that hold up to questions. Certificates alone rarely do.",
    ask: "Which of my projects would you talk about in an interview?",
  },
  {
    name: "Work or study abroad",
    keep: "Your experience, and the option of a global company’s office in India.",
    learn:
      "What visas, fees and timing look like this year, not three years ago.",
    ask: "Knowing what you know now, would you go again?",
  },
];

export const TALKS = [
  {
    title: "Talk to someone doing the job",
    text: "Ask about an ordinary Tuesday. It tells you more than any job description.",
  },
  {
    title: "Talk to someone who hires for it",
    text: "Upload your CV once you’re booked. Ask what they’d want to see before calling you.",
  },
  {
    title: "Practise with someone who interviews",
    text: "Do the round once with nothing riding on it, and find out where you’d get stuck.",
  },
];

export const BEFORE_RESIGNING = [
  "Read your notice-period clause again. Check the length, and whether you can buy it out.",
  "Look up the return dates on any joining or retention bonus.",
  "Collect your payslips, Form 16 and experience letters while it’s still easy.",
  "Wait for the signed offer with a joining date. A phone call isn’t one.",
  "Compare monthly in-hand pay, not the hike percentage.",
  "Decide now what you’ll say if they ask you to stay.",
];

export const FAQS: Faq[] = [
  {
    question: "I’ve spent years in support. Is it too late?",
    answer:
      "People do move, and the years count for more than they feel like they do. How long it takes depends on the route, which is a good first question for someone who took it.",
  },
  {
    question: "What if they tell me not to switch?",
    answer:
      "Then you’ve found out early, for the price of one call. The experts here have their own careers.",
  },
  {
    question: "Do I have to sign up for months?",
    answer:
      "No. One call is one call. If you’d like someone alongside you for the whole move, some experts also offer mentorship.",
  },
  {
    question: "Can I share my company’s work?",
    answer:
      "Please don’t. Describe the shape of the problem instead. It’s enough for your expert, and it keeps you on the right side of your contract.",
  },
  {
    question: "I live outside India. Can I book?",
    answer: "Yes. Prices are in rupees, and your bank converts the amount.",
  },
];
