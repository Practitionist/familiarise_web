/** Help Center categories, in display order; the article generator reads this order. */

export interface SupportCategory {
  slug: string;
  /** The short name the help centre's own pages show. */
  heading: string;
  /** The name in page titles and in the dashboards' help panels. */
  title: string;
  description: string;
}

export const supportCategories: SupportCategory[] = [
  {
    slug: "getting-started",
    heading: "Your account",
    title: "Getting started & account",
    description:
      "Sign up, sign in, verification, passwords, SSO, and managing your account and data.",
  },
  {
    slug: "booking",
    heading: "Booking, moving and cancelling",
    title: "Booking, rescheduling & cancellations",
    description:
      "Session types, picking slots, timezones, trials, rescheduling, cancellations, and no-shows.",
  },
  {
    slug: "payments",
    heading: "Payments, refunds and invoices",
    title: "Payments, refunds, credits & invoices",
    description:
      "Checkout failures, payment links, refunds, referral credits, GST invoices, and chargebacks.",
  },
  {
    slug: "video",
    heading: "Joining your call",
    title: "Joining & troubleshooting video",
    description:
      "Pre-join checks, joining, drops and rejoins, recording consent, and in-session chat.",
  },
  {
    slug: "recordings",
    heading: "Recordings and files",
    title: "Recordings, materials & documents",
    description:
      "Finding recordings, replays, expiry, uploading documents, and class materials.",
  },
  {
    slug: "experts",
    heading: "For experts",
    title: "For experts",
    description:
      "Verification, availability and pricing, booking requests, payouts, and reviews.",
  },
  {
    slug: "organizations",
    heading: "For organisations",
    title: "For organizations",
    description:
      "Sponsorship models, wallet and invoice billing, members and roles, SSO.",
  },
  {
    slug: "help",
    heading: "Notifications, privacy and getting help",
    title: "Notifications, privacy, security & getting help",
    description:
      "Notification preferences, cookies, safety, tickets, and contacting support.",
  },
];
