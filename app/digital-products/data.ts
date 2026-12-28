import type { Faq } from "@/components/marketing/types";

export const CTA = { label: "Browse the shelf", href: "/explore/products" };

/** The example product drawn on the page; it is not a listing. */
export const SAMPLE_GROUPS = [
  {
    title: "Start here",
    files: [
      {
        type: "PDF",
        colour: "bg-[#b3173f]",
        name: "How to read an offer letter",
      },
    ],
  },
  {
    title: "Templates",
    files: [
      {
        type: "XLS",
        colour: "bg-[#2f7a4d]",
        name: "CTC to in-hand calculator",
      },
      {
        type: "DOC",
        colour: "bg-[#1b45b4]",
        name: "Six emails you’ll need to send",
      },
    ],
  },
];

export const KINDS = [
  "E-books",
  "Templates",
  "Video",
  "Audio",
  "Images",
  "File packs",
];

export const REFUND_STATES = [
  {
    tab: "Not opened yet",
    when: "You’ve bought it but haven’t downloaded or played it",
    result: "Full refund.",
    text: "Just ask our support team.",
  },
  {
    tab: "Downloaded or played",
    when: "You’ve downloaded or played it",
    result: "It’s yours to keep.",
    text: "The refund window closes at your first download or play. If a file is broken, contact support.",
  },
];

export const FAQS: Faq[] = [
  {
    question: "Is this a subscription?",
    answer: "No. One payment for each product, and some are free.",
  },
  {
    question: "What if I need help with it?",
    answer:
      "Open the maker’s profile. If they offer one-to-one calls, you can book one.",
  },
  {
    question: "Can I review it?",
    answer: "Yes, after you first download or play it.",
  },
];
