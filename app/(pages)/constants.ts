import {
  COMPANY_INFO,
  GRIEVANCE_OFFICER_CONTACT,
  type ContactPoint,
} from "@/lib/company";
import {
  STATUTORY_ACK_HOURS,
  STATUTORY_RESOLUTION_DAYS,
} from "@/lib/support/sla";

export const ACK_PROMISE_COPY = `within ${STATUTORY_ACK_HOURS} hours` as const;

export const GRIEVANCE_OFFICER = {
  ...GRIEVANCE_OFFICER_CONTACT,
  ackPromise: ACK_PROMISE_COPY,
  resolutionPromise: `within ${STATUTORY_RESOLUTION_DAYS} days`,
} as const;

/** The contact and demo forms' Turnstile errors; the email is the way round a blocked check. */
export const CONTACT_CAPTCHA_COPY = {
  missing: `Wait for the security check above the button to finish, then send again. If it never appears, a privacy extension or network filter may be blocking challenges.cloudflare.com; try another browser or email ${GRIEVANCE_OFFICER.email}.`,
  failed: `The security check didn't pass. Please send again. If it keeps failing, try another browser or email ${GRIEVANCE_OFFICER.email}.`,
  unavailable: `We couldn't complete the security check just now, so nothing was sent. Please try again in a minute. If it keeps failing, email ${GRIEVANCE_OFFICER.email}.`,
} as const;

export const POLICY_DATES = {
  privacyLastUpdated: "December 29, 2026",
  termsLastUpdated: "December 24, 2026",
  refundLastUpdated: "December 24, 2026",
  grievanceLastUpdated: "December 28, 2026",
  reviewsPolicyLastUpdated: "December 2026",
  howWeRankLastUpdated: "December 18, 2026",
} as const;

export const ANTI_SCAM_NOTICE =
  "Familiarise support will never ask for your OTP, UPI PIN, card CVV, or screen-sharing access." as const;

// Business Hours
export const BUSINESS_HOURS = {
  weekdays: "Monday - Friday: 9:00 AM - 6:00 PM IST",
  saturday: "Saturday: 10:00 AM - 4:00 PM IST",
  sunday: "Sunday: Closed",
} as const;

// Contact Form Categories
export const INQUIRY_CATEGORIES = [
  { value: "", label: "Select a category" },
  { value: "general", label: "General Inquiry" },
  { value: "technical", label: "Technical Support" },
  { value: "billing", label: "Billing & Payments" },
  { value: "booking", label: "Booking Issues" },
  { value: "expert", label: "Expert Support" },
  { value: "grievance", label: "Grievance Redressal" },
  { value: "enterprise", label: "Enterprise / Platform demo" },
  { value: "team-training", label: "Team training program" },
  { value: "feedback", label: "Feedback" },
  { value: "other", label: "Other" },
] as const;

// Support Resources Links
export const SUPPORT_LINKS = [
  { href: "/support", label: "Help Center" },
  { href: "/grievance", label: "Grievance Redressal" },
  { href: "/reviews-policy", label: "Reviews & Moderation Policy" },
  { href: "/how-we-rank", label: "How We Rank Experts & Programs" },
  { href: "/pricing", label: "Pricing & Platform Fees" },
  { href: "/refund", label: "Cancellation & Refund Policy" },
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/terms", label: "Terms & Conditions" },
] as const;

// Page Meta Information
export const PAGE_META = {
  contact: {
    title: "Contact Us",
    description:
      "Questions about a class, a booking, a payment or a refund? Reach the team behind Familiarise.",
  },
  pricing: {
    title: "Pricing",
    description:
      "Experts set their prices in INR. You see the full amount you will pay before you pay.",
  },
  privacy: {
    title: "Privacy Policy",
    description:
      "Your privacy is important to us. This policy explains how we collect, use, and protect your personal information.",
  },
  terms: {
    title: "Terms & Conditions",
    description: "Please read these terms carefully before using our services",
  },
  refund: {
    title: "Cancellation & Refund Policy",
    description:
      "Understanding our cancellation and refund procedures for all service types",
  },
  support: {
    title: "Help Center",
    description:
      "Guides and answers for booking, payments, video sessions, payouts, and organisations",
  },
} as const;

// Pricing Page Data
export const PRICING_DATA = {
  paymentMethods: [
    "Credit Cards",
    "Debit Cards",
    "UPI",
    "Net Banking",
    "Wallets",
  ],
} as const;

/** The pricing page's FAQ; the two GST answers follow the platform's registration. */
export function pricingFaqs(
  gstRegistered: boolean,
): { question: string; answer: string }[] {
  const bank =
    "Your bank or card issuer may apply its own charges, which we do not control.";
  return [
    {
      question: "How do I know the price before booking?",
      answer: gstRegistered
        ? "The list price of each class, webinar, session or plan is shown on the expert's profile and on the booking page, as the all-in price including GST. At checkout the total is shown again before you confirm."
        : "The price of each class, webinar, session or plan is shown on the expert's profile and on the booking page. It is the price you pay, and the total is shown again at checkout before you confirm.",
    },
    {
      question: "Are there any additional fees?",
      answer: gstRegistered
        ? `Familiarise adds no booking fee. The only addition to the expert's price is GST (18% for buyers in India), already included in the price shown. ${bank}`
        : `Familiarise adds no booking fee and no tax is added at the moment. ${bank}`,
    },
    {
      question: "Can I get a refund if I cancel?",
      answer:
        "Yes. Refund eligibility depends on when you cancel and on the type of service, and approved refunds go back to your original payment method.",
    },
    {
      question: "Why do prices vary between experts?",
      answer:
        "Experts set their own prices based on their expertise, experience, qualifications, and demand. This lets you choose an expert who fits your budget while experts are fairly paid for their knowledge and time.",
    },
    {
      question: "Do you offer discounts or promotional pricing?",
      answer:
        "A discount code can be entered at checkout. Subscribe to our newsletter to hear about promotions when we run them.",
    },
    {
      question: "How are experts paid?",
      answer:
        "Experts are paid after the session has been delivered and a short hold period has passed. The platform fee is deducted and the rest is transferred to the expert's registered bank account.",
    },
  ];
}

// Helper function to get mailto link
export const getMailtoLink = (email: string = COMPANY_INFO.email) =>
  `mailto:${email}`;

// Helper function to get tel link
export const getTelLink = (phone: string) =>
  `tel:${phone.replace(/[\s()-]/g, "")}`;

/** The landline and mobile rows a page prints for a contact point; an empty number is omitted. */
export const contactNumberRows = (contact: ContactPoint) =>
  [
    { label: "Landline", value: contact.landline },
    { label: "Mobile", value: contact.mobile },
  ].filter((row) => row.value.trim() !== "");
