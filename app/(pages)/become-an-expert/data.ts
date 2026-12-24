import type { Cta, Faq } from "@/components/marketing/types";

export const CTA: Cta = { label: "Apply to join", href: "/auth/signup" };

export const STEPS = [
  {
    title: "Apply.",
    text: "Tell us who you are and what you do. It’s free to apply.",
  },
  {
    title: "Talk with our founder.",
    text: "A real conversation, and a check of your employer by work email or LinkedIn, before you can take bookings.",
  },
  {
    title: "Set your prices and formats.",
    text: "Decide what you teach, how, and what it costs.",
  },
  {
    title: "Open the hours you want.",
    text: "People book only the slots you’ve opened.",
  },
];

export const FORMATS = [
  {
    title: "One-to-one",
    text: "A video call about one person’s question.",
    href: "/one-to-one",
  },
  {
    title: "Mentorship",
    text: "The same person, week after week, on one goal.",
    href: "/mentorship",
  },
  {
    title: "Classes",
    text: "A group, a skill and a set of dates.",
    href: "/classes",
  },
  {
    title: "Webinars",
    text: "One live event for a bigger room.",
    href: "/webinars",
  },
  {
    title: "Digital products",
    text: "Guides, templates, audio or video that people keep.",
    href: "/digital-products",
  },
];

export const CARE = [
  {
    title: "Payments",
    text: "People pay through Razorpay. Your share is paid out in rupees to your bank account.",
  },
  {
    title: "Reminders",
    text: "Session reminders go out 24 hours, 1 hour and 15 minutes before you start.",
  },
  {
    title: "Video room",
    text: "Sessions happen in our own video room, so there’s no link to set up.",
  },
  {
    title: "Refunds",
    text: "When a refund is due, we send the money back to the buyer.",
  },
  {
    title: "Tax records",
    text: "Tax deducted at source is recorded and shown with your earnings.",
  },
];

export const needs = (gstRegistered: boolean): string[] => [
  "Professional experience we can check",
  gstRegistered
    ? "Your PAN and tax details, so we can deduct TDS correctly and issue compliant invoices on your behalf"
    : "Your PAN and tax details, so we can deduct TDS correctly and keep your tax records",
  "An Indian bank account for payouts",
  "Some open hours, whenever they suit you",
];

export const faqs = (gstRegistered: boolean, hostOrgsOpen: boolean): Faq[] => [
  {
    question: "What does it cost to join?",
    answer:
      "Nothing. There’s no listing fee and no subscription. We earn only when you do, through a platform fee on what you sell.",
  },
  {
    question: "Who decides my price?",
    answer:
      "You do. You set the price of every plan you offer and can change it any time. People see the full price before they book.",
  },
  {
    question: "What happens about tax?",
    answer: gstRegistered
      ? "TDS is deducted at the applicable rate and recorded against your PAN, and GST-compliant invoices are generated for each booking. The records are in your dashboard when you file."
      : "TDS is deducted at the applicable rate and recorded against your PAN, and a receipt is issued for each booking. The records are in your dashboard when you file.",
  },
  {
    question: "Do I have to commit to a number of hours?",
    answer:
      "No. There’s no minimum. You open hours when it suits you, and people can book only those.",
  },
  {
    question: "Can my agency or institution join instead of just me?",
    answer: hostOrgsOpen
      ? "Yes. Organisations can host their own experts on Familiarise and appear in the public directory. Get in touch and we’ll set it up with you."
      : "Not yet. Organisation hosting isn’t open. You can apply on your own today, or get in touch about your team.",
  },
];
