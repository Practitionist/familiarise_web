import type { Faq } from "@/components/marketing/types";

export const CTA = {
  label: "Find someone to talk to",
  href: "/explore/experts",
};

/** An example offer. The yearly lines above the joining bonus add up to `CTC`. */
export const CTC = "₹12,00,000";

export const OFFER = [
  {
    line: "Basic, HRA and allowances",
    amount: "₹9,99,312",
    title: "This is the part you’ll see each month.",
    text: "Before your own provident fund share and income tax come out. When you compare two offers, compare this line first.",
    ask: "What will my monthly in-hand be?",
  },
  {
    line: "Employer’s provident fund and gratuity",
    amount: "₹80,688",
    title: "Real money, but not for now.",
    text: "Your company sets it aside for you. It counts towards the big number, and it won’t reach your bank account this month.",
    ask: "Is the employer’s share counted inside the total?",
  },
  {
    line: "Variable pay",
    amount: "₹1,20,000",
    title: "This one depends.",
    text: "It’s written at its full value, and paid by how the company and you are rated that year.",
    ask: "What share of it was actually paid out last year?",
  },
  {
    line: "Joining bonus",
    amount: "₹1,00,000",
    title: "Yours, if you stay long enough.",
    text: "Many letters ask for it back if you leave within a set time. Look for the word “recovery”.",
    ask: "Until what date would I have to return this?",
  },
  {
    line: "Notice period",
    amount: "90 days",
    title: "The line your next employer will care about.",
    text: "Some companies can’t wait three months. It’s easier to discuss now than after you’ve joined.",
    ask: "Can I buy out the notice, and who pays?",
  },
];

export const TALKS = [
  {
    name: "Asking for a raise",
    before: "I was hoping there might be some room…",
    after:
      "I’ve taken on the release work since April. I’d like my pay to reflect that. Can we talk about how?",
    note: "Start with the work. The number is easier to say after it.",
  },
  {
    name: "Answering an offer",
    before: "That sounds fine, thank you.",
    after:
      "Thank you, I’m really interested. May I have until Friday to read the letter properly?",
    note: "Taking two days is normal. You can be keen and careful at once.",
  },
  {
    name: "Asking for better work",
    before: "I’m kind of stuck on support tickets.",
    after:
      "I’d like one feature of my own this quarter. What would you need to see from me first?",
    note: "Ask for one clear thing, and ask what it would take.",
  },
  {
    name: "Saying no kindly",
    before: "I’ll try to fit it in.",
    after:
      "I can do this or the migration by Thursday, not both. Which one matters more to you?",
    note: "You aren’t refusing. You’re letting them choose.",
  },
];

export const BRING = [
  "Two offers that look the same on paper",
  "A title that hasn’t moved in two years",
  "An appraisal you’re dreading",
  "What to learn next, and what to skip",
  "Whether to stay for the bonus",
  "A manager you can’t quite read",
];

export const FAQS: Faq[] = [
  {
    question: "I only have one question. Is a whole call too much?",
    answer:
      "Not at all. Some experts offer calls as short as 30 minutes. The length and the price are both on their profile.",
  },
  {
    question: "Will my employer find out?",
    answer:
      "Not from us. You book as yourself, and we don’t contact your employer about a booking you pay for.",
  },
  {
    question: "Can you tell me what I should be paid?",
    answer:
      "We can’t promise a number. Someone who has hired for your kind of role can tell you what they’ve seen, and help you ask well.",
  },
  {
    question: "Can they read my offer letter first?",
    answer:
      "Yes. Once your booking is confirmed you can upload it, and your expert can read it before you talk. Hide anything you’d rather not share.",
  },
  {
    question: "What if I choose the wrong person?",
    answer:
      "Cancel at least 24 hours before and you get a full refund. Then choose someone else.",
  },
];
