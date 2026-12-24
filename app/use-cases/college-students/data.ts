import { CONSULTATION_HOST_NO_SHOW_ANSWER } from "@/lib/support/session-outcome-copy";

export const HERO = {
  eyebrow: "For college students in India",
  title: "Practise your placement interview before the real one.",
  subtitle:
    "Book a 1:1 video call with an expert for a mock round, a resume review, or a straight answer on job versus higher studies. Each expert's price is on their profile, in rupees.",
  note: "Cancel 24 hours ahead and you get all your money back. Pay by UPI, card or net banking.",
  cta: { label: "Find an expert", href: "/explore/experts" },
};

const search = (term: string) =>
  `/explore/experts?search=${encodeURIComponent(term)}`;

export const NEEDS = [
  {
    title: "A mock interview",
    description: "DSA, system design, case, guesstimate or HR.",
    href: search("Interview Prep"),
  },
  {
    title: "DSA help",
    description: "Find where you get stuck and what to practise next.",
    href: search("DSA"),
  },
  {
    title: "System design",
    description: "Talk through a design with someone who asks follow-ups.",
    href: search("System Design"),
  },
  {
    title: "Data science",
    description: "Which projects to show, and how to explain them.",
    href: search("Data Science"),
  },
  {
    title: "Business roles",
    description: "Cases, guesstimates and what the work is like.",
    href: search("Business"),
  },
  {
    title: "Creative work",
    description: "Portfolio feedback before you send it out.",
    href: search("Creative Arts"),
  },
];

export const SITUATIONS = {
  title: "What usually goes wrong in placement season",
  intro: "Most of it happens before the first interview.",
  items: [
    {
      title: "You find out about the cutoff too late",
      description:
        "Marks, CGPA, branch and backlog rules remove you from drives before anyone meets you. Find out early which of them you can still change.",
    },
    {
      title: "The company you want never visits",
      description:
        "Then you need referrals, direct applications and a resume that gets past a keyword filter. Colleges rarely teach any of this.",
    },
    {
      title: "Your seniors' advice is three years old",
      description:
        "Interview formats and the fresher market keep changing. Ask someone who has seen the recent ones.",
    },
    {
      title: "Job, GATE, CAT, GRE or UPSC?",
      description:
        "Each exam costs about a year, and forms close before most people feel ready. Talk to someone who picked the path you are weighing.",
    },
  ],
};

export const SEASON = {
  title: "Your placement year, month by month",
  intro:
    "Calendars differ by college, so treat this as the usual order of things.",
  items: [
    {
      label: "Pre-final year",
      title: "Go after the summer internship",
      description:
        "A pre-placement offer is the shortest way through the season, and you earn it a year early. Getting shortlisted for an internship takes its own preparation.",
    },
    {
      label: "Before the season opens",
      title: "Read your placement cell's rules",
      description:
        "Check which companies you are eligible for, what counts as a dream offer at your college, and when accepting one takes you out of placements.",
    },
    {
      label: "Before the drives",
      title: "Fix the resume and finish one project",
      description:
        "Write what you built and what changed because of it. Keep one project you can defend when someone pushes on it.",
    },
    {
      label: "Drive season",
      title: "Practise the round you will sit",
      description:
        "Aptitude, DSA, system design, case and HR rounds differ by company. An hour of mock interview shows you where you stand.",
    },
    {
      label: "After campus",
      title: "Apply off campus",
      description:
        "Many people get their first job this way. It runs on referrals, timing and a lot of applications, alongside any exam you are sitting.",
    },
  ],
};

export const COMPARISON = {
  title: "How this compares with the other options",
  columns: [
    "Free advice online",
    "Cohort or pay-after-placement",
    "Familiarise",
  ],
  rows: [
    {
      criterion: "What you pay",
      values: [
        "Nothing.",
        "A program fee, or a share of your future salary.",
        "The expert's price, shown before you book.",
      ],
    },
    {
      criterion: "What you sign up for",
      values: ["Nothing.", "A fixed batch or a minimum term.", "One session."],
    },
    {
      criterion: "Who you talk to",
      values: [
        "Whoever replies.",
        "Whoever the program assigns.",
        "The person you pick from their profile.",
      ],
    },
    {
      criterion: "If it does not work out",
      values: [
        "You lose an evening.",
        "Depends on the refund terms you signed.",
        "Full refund if you cancel 24 hours ahead.",
      ],
    },
  ],
};

export const FAQS = {
  title: "Questions students ask",
  items: [
    {
      question: "How much does a session cost?",
      answer:
        "Each expert sets their own price and it is on their profile in rupees. There is no separate booking fee. Any GST that applies is shown before you pay.",
    },
    {
      question: "I'm from a tier-2 or tier-3 college. Is this for me?",
      answer:
        "Yes. Your college decides who visits campus. Off campus is up to you, and you can pick an expert by what they have done.",
    },
    {
      question: "What if I need to cancel?",
      answer:
        "Cancel at least 24 hours before the start time for a full refund. If your expert cancels, you are refunded in full at any time.",
    },
    {
      question: "What if the expert doesn't turn up?",
      answer: CONSULTATION_HOST_NO_SHOW_ANSWER,
    },
    {
      question: "Can I send my resume before the call?",
      answer:
        "Yes, once your booking is confirmed. Upload it from the booking's Documents page. Your expert can reply with written feedback or a file.",
    },
    {
      question: "Are the experts verified?",
      answer:
        "Experts submit identity and credential documents, and our staff review them before a profile is marked Verified. Only someone who has completed a session can leave a review.",
    },
    {
      question: "Can I reschedule if a drive clashes?",
      answer:
        "Yes. With more than 24 hours to go you can move it yourself. Closer than that, a 1:1 session can still move if your expert agrees. Each side can move a session twice.",
    },
  ],
};
