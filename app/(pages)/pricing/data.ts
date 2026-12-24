import type { Faq } from "@/components/marketing/types";

import { pricingFaqs } from "../constants";

export const CTA = { label: "Find an expert", href: "/explore/experts" };

export const COSTS = [
  {
    offer: "One-to-one",
    priced: "Per call",
    text: "The expert sets a price for each length of call they offer.",
    href: "/one-to-one",
  },
  {
    offer: "Mentorship",
    priced: "For the whole plan",
    text: "One price, set by how often you meet and for how long.",
    href: "/mentorship",
  },
  {
    offer: "Class",
    priced: "For the whole class",
    text: "Shown before you enrol, and paid when you do.",
    href: "/classes",
  },
  {
    offer: "Webinar",
    priced: "Per seat",
    text: "The host sets the price. Some webinars are free.",
    href: "/webinars",
  },
  {
    offer: "Digital product",
    priced: "Once",
    text: "One payment to keep it in your library. Some are free.",
    href: "/digital-products",
  },
];

/** The shared pricing FAQs, without the claim that promotions have already run. */
export function faqs(gstRegistered: boolean): Faq[] {
  return pricingFaqs(gstRegistered).map((faq) =>
    faq.question.includes("promotional")
      ? {
          question: faq.question,
          answer:
            "A discount code can be entered at checkout. Subscribe to our newsletter to hear about promotions when we run them.",
        }
      : faq,
  );
}
