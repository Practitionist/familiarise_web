export const WAYS = [
  {
    id: "call",
    title: "One-to-one",
    line: "A private video call about your own question.",
  },
  {
    id: "mentorship",
    title: "Mentorship",
    line: "The same person beside you for a few months.",
  },
  {
    id: "classes",
    title: "Live classes",
    line: "A small group, set dates and course materials.",
  },
  {
    id: "webinars",
    title: "Live webinars",
    line: "One topic, one session, and your questions answered.",
  },
  {
    id: "products",
    title: "Digital products",
    line: "Guides, templates and videos to keep.",
  },
] as const;

export type WayId = (typeof WAYS)[number]["id"];

export const BENEFITS = [
  {
    title: "Learn live",
    description:
      "Ask questions in classes, webinars and private sessions, and hear the answer there and then.",
  },
  {
    title: "Vetted experts",
    description:
      "Experts are reviewed before they’re listed, and live-session reviews come from people who attended.",
  },
  {
    title: "People who practise",
    description:
      "Study with working professionals in technology, business, design and more.",
  },
  {
    title: "At your pace",
    description:
      "Pick your time and format, from a single session to a full course.",
  },
];

export const BANDS: {
  id: WayId;
  title: string;
  line: string;
  link: string;
  href: string;
  ground: string;
}[] = [
  {
    id: "call",
    title: "One-to-one",
    line: "A private video call about the thing you’re stuck on. Bring your questions, and your documents too.",
    link: "See one-to-one calls",
    href: "/one-to-one",
    ground: "bg-[#1b45b4]",
  },
  {
    id: "mentorship",
    title: "Mentorship",
    line: "One person beside you for a few months, with a plan you both follow and chat for as long as it lasts.",
    link: "See mentorship",
    href: "/mentorship",
    ground: "bg-[#6a1030]",
  },
  {
    id: "classes",
    title: "Classes",
    line: "A small group, set dates and a teacher who can hear you. Raise your hand and join them on stage.",
    link: "Browse classes",
    href: "/classes",
    ground: "bg-[#14264f]",
  },
  {
    id: "webinars",
    title: "Webinars",
    line: "One live session on one topic, in your browser. Ask a question, upvote others and watch the host take it on screen.",
    link: "Browse webinars",
    href: "/webinars",
    ground: "bg-[#2b0a2e]",
  },
  {
    id: "products",
    title: "Digital products",
    line: "Guides, templates and videos to go through when it suits you. One payment, and it stays in your library.",
    link: "Browse products",
    href: "/digital-products",
    ground: "bg-[#1c1a17]",
  },
];

export const HOW_IT_WORKS = [
  {
    title: "Find your expert",
    description:
      "Browse by field, or by the thing you’re stuck on. See what each person does, what they charge and what people said after attending.",
  },
  {
    title: "Book a session",
    description:
      "Choose a call, a class or a webinar, then a time that suits you. The total is shown before you pay, with no booking fee.",
  },
  {
    title: "Connect and learn",
    description:
      "Join in our own video room, right in the browser. Share your screen and keep materials alongside.",
  },
  {
    title: "Grow together",
    description:
      "Come back to your materials and library, leave a review, and book the next one when you’re ready.",
  },
];

export const PLATFORM_FEATURES = [
  {
    id: "video",
    title: "HD video calls",
    description:
      "Video with screen sharing, built on Stream. It runs in your browser.",
  },
  {
    id: "schedule",
    title: "Smart scheduling",
    description:
      "Times show in your own time zone. Experts set weekly hours and one-off slots.",
  },
  {
    id: "payments",
    title: "Secure payments",
    description:
      "Payments are processed by Razorpay. Refunds and dispute handling are built in.",
  },
  {
    id: "dashboard",
    title: "Personal dashboard",
    description:
      "Your bookings, sessions and library in one place. Experts see earnings and analytics too.",
  },
  {
    id: "recordings",
    title: "Session recordings",
    description:
      "A one-to-one call is recorded only if you both agree. It’s off until then. For classes and webinars, the host decides.",
  },
  {
    id: "reviews",
    title: "Reviews and ratings",
    description:
      "Rate your session after you’ve attended. Reviews come only from people who booked and were there.",
  },
  {
    id: "verified",
    title: "Verified experts",
    description:
      "Experts listed in the directory have had their profile and documents reviewed.",
  },
  {
    id: "messaging",
    title: "Messaging",
    description:
      "Chat with your expert once a one-to-one or mentorship booking is confirmed.",
  },
  {
    id: "support",
    title: "Support system",
    description:
      "Open a case about a session or a payment and follow it until it’s settled. Cases are ranked by priority.",
  },
  {
    id: "documents",
    title: "Document review",
    description:
      "Add a resume or portfolio, up to 10 MB, to a confirmed booking for your expert to read.",
  },
  {
    id: "materials",
    title: "Learning materials",
    description:
      "Experts can add resources, guides and materials to their plans.",
  },
  {
    id: "seats",
    title: "Live seat counts",
    description:
      "Every class and webinar shows how many seats are left, and hosts can open more.",
  },
] as const;

export type FeatureId = (typeof PLATFORM_FEATURES)[number]["id"];

export const PROMISES = [
  {
    title: "We look before they’re listed",
    text: "Every expert in the directory has had their profile and documents reviewed.",
  },
  {
    title: "The total comes first",
    text: "No booking fee. The total is shown before you pay. Razorpay processes the payment, and we don’t store card details.",
  },
  {
    title: "Plans can change",
    text: "Cancel a one-to-one, mentorship or class session 24 hours or more ahead for all of it back, or 2 to 24 hours ahead for half. If the expert cancels, you get back all of what wasn’t held.",
  },
  {
    title: "Reviews from people who were there",
    text: "For live sessions, only people who booked and attended can leave one.",
  },
];

export const SITUATIONS = [
  {
    who: "College students",
    border: "border-[#1b45b4]",
    ink: "text-[#1b45b4]",
    hover: "hover:border-[#1b45b4] hover:text-[#1b45b4]",
    question: "Placements start in August. What should I fix first?",
    worries: [
      "My resume has projects but no replies",
      "I freeze in coding rounds",
      "I don’t know whether to sit for a master’s",
    ],
    link: "Help for students",
    href: "/use-cases/college-students",
  },
  {
    who: "Early career",
    border: "border-[#6a1030]",
    ink: "text-[#6a1030]",
    hover: "hover:border-[#6a1030] hover:text-[#6a1030]",
    question: "I’ve been here two years. Am I learning enough?",
    worries: [
      "My work is mostly tickets and bug fixes",
      "A review is coming and I want to ask for more",
      "I’ve been asked to lead someone for the first time",
    ],
    link: "Help early in your career",
    href: "/use-cases/early-career",
  },
  {
    who: "Career switchers",
    border: "border-[#14264f]",
    ink: "text-[#14264f]",
    hover: "hover:border-[#14264f] hover:text-[#14264f]",
    question: "Can I move into design without starting from zero?",
    worries: [
      "I want to know what carries over from my job",
      "I need one project that proves I can do it",
      "I can only study on evenings and weekends",
    ],
    link: "Help with a switch",
    href: "/use-cases/career-switchers",
  },
];

export const FAQ_ITEMS = [
  {
    question: "How do I find the right expert for my needs?",
    answer:
      "Start with a field, or with the thing you’re stuck on. Each profile shows what the person does, what they charge and what people said after attending. You can filter by field, experience, availability and price.",
  },
  {
    question: "What types of sessions are available?",
    answer:
      "Live one-to-one video calls, mentorship with the same person over a few months, classes across set dates and webinars on a single topic. There are digital products too, for your own time.",
  },
  {
    question: "How does the payment and refund process work?",
    // A missed consultation or webinar is refunded automatically; only a
    // missed class gets a free make-up first.
    answer:
      "Razorpay processes payments in rupees. There’s no booking fee, and the total is shown before you pay. For one-to-one, mentorship and class sessions, you get all of it back if you cancel 24 hours or more ahead, half between 2 and 24 hours, and nothing under 2 hours. Cancelling closes 15 minutes before. A webinar can be cancelled for free until the host’s cut-off, at least 24 hours before and shown before you pay. If the expert or host cancels, you get back all of what wasn’t held. If your expert doesn’t show up to a one-to-one, you’re refunded in full once that’s confirmed, usually after a 48-hour check. A missed class session is offered a free make-up first: if you can't make it, choose \"Can't make it — refund this session\" on your booking before the make-up starts and that session is refunded, and a make-up you miss without choosing is not refunded; if no make-up is scheduled within 14 days, the session is refunded automatically. A missed webinar has no replacement session: it is refunded automatically 14 days after we confirm what happened.",
  },
  {
    question: "Can I become an expert on the platform?",
    answer:
      "Yes. Apply from the Become an expert page. We review your profile and documents before you’re listed in the directory.",
  },
  {
    question: "What if I need to reschedule a session?",
    answer:
      "You can move a one-to-one up to twice. With under 24 hours to go, your expert has to accept the new time.",
  },
];

export const ENTERPRISE_FEATURES: {
  title: string;
  description: string;
  needsOrgBilling?: boolean;
  needsHostOrgs?: boolean;
  /** Said after the description while company billing is closed. */
  soon?: boolean;
}[] = [
  {
    title: "Team training",
    description:
      "Book experts for a whole group, with one plan that covers every seat.",
    soon: true,
  },
  {
    title: "Sponsored sessions",
    description:
      "Set a budget. Only the people you assign will be able to use it, choosing their own experts.",
    soon: true,
  },
  {
    title: "What stays private",
    description:
      "Your organisation sees that a session was booked, and with whom. What you talk about stays between you and your expert.",
  },
  {
    title: "Run your own expert network",
    needsHostOrgs: true,
    description:
      "Agencies and institutions can host their experts on Familiarise and take a share of every booking.",
  },
];

export const EXPERT_POINTS = [
  "Set your own rates",
  "Open the hours that suit you",
  "Build your name with every session",
];

/** How many rows "Starting soon" shows at most, whichever filters are on. */
export const UPCOMING_ROWS = 9;
