/** Help Center categories, in display order; the article generator reads this order. */

export interface SupportSubcategory {
  title: string;
  description: string;
}

export interface SupportCategory {
  slug: string;
  title: string;
  description: string;
  /** Key into the lucide icon map in `CategoryGrid.tsx` / `[category]/page.tsx`. */
  icon: string;
  subcategories: SupportSubcategory[];
}

export const supportCategories: SupportCategory[] = [
  {
    slug: "getting-started",
    title: "Getting started & account",
    description:
      "Sign up, sign in, verification, passwords, SSO, and managing your account and data.",
    icon: "account",
    subcategories: [
      {
        title: "Sign up & verification",
        description: "Create an account and verify your email address.",
      },
      {
        title: "Sign in & passwords",
        description: "Sign in, reset a forgotten password, or change it.",
      },
      {
        title: "Work SSO",
        description: "Sign in through your organisation's identity provider.",
      },
      {
        title: "Account & data",
        description: "Age requirements, consent, export, and deletion.",
      },
    ],
  },
  {
    slug: "booking",
    title: "Booking, rescheduling & cancellations",
    description:
      "Session types, picking slots, timezones, trials, rescheduling, cancellations, and no-shows.",
    icon: "booking",
    subcategories: [
      {
        title: "Finding & booking",
        description: "Session types, slots, timezones, and trials.",
      },
      {
        title: "Rescheduling",
        description: "Move a session, respond to proposals, withdraw requests.",
      },
      {
        title: "Cancelling & no-shows",
        description: "Refund percentages, deadlines, and missed sessions.",
      },
    ],
  },
  {
    slug: "payments",
    title: "Payments, refunds, credits & invoices",
    description:
      "Checkout failures, payment links, refunds, referral credits, GST invoices, and chargebacks.",
    icon: "payments",
    subcategories: [
      {
        title: "Paying",
        description: "Methods, failed payments, and expired payment links.",
      },
      {
        title: "Refunds",
        description:
          "Timelines, statuses, appeals, and how refund amounts work.",
      },
      {
        title: "Credits & invoices",
        description: "Referral credits, discounts, GST invoices, chargebacks.",
      },
    ],
  },
  {
    slug: "video",
    title: "Joining & troubleshooting video",
    description:
      "Pre-join checks, joining, drops and rejoins, recording consent, and in-session chat.",
    icon: "video",
    subcategories: [
      {
        title: "Joining",
        description: "How to join, devices, permissions, and join errors.",
      },
      {
        title: "During the call",
        description: "Drops, rejoining, recording consent, and chat.",
      },
    ],
  },
  {
    slug: "recordings",
    title: "Recordings, materials & documents",
    description:
      "Finding recordings, replays, expiry, uploading documents, and class materials.",
    icon: "recordings",
    subcategories: [
      {
        title: "Recordings & replays",
        description: "Access, processing delays, purchase, and expiry.",
      },
      {
        title: "Documents & materials",
        description: "Uploads for review and class handouts.",
      },
    ],
  },
  {
    slug: "experts",
    title: "For experts",
    description:
      "Verification, availability and pricing, booking requests, payouts, and reviews.",
    icon: "experts",
    subcategories: [
      {
        title: "Becoming an expert",
        description: "Verification documents and resubmission.",
      },
      {
        title: "Availability & requests",
        description: "Calendars, pricing, and handling booking requests.",
      },
      {
        title: "Earnings & reputation",
        description: "Payouts, TDS, reviews, and private feedback.",
      },
    ],
  },
  {
    slug: "organizations",
    title: "For organizations",
    description:
      "Sponsorship models, wallet and invoice billing, members and roles, SSO.",
    icon: "organizations",
    subcategories: [
      {
        title: "Plans & programs",
        description: "Sponsor vs host, seat packs, credit pools.",
      },
      {
        title: "Billing & members",
        description: "Wallet, invoices, invites, and roles.",
      },
      {
        title: "SSO & retention",
        description: "Identity setup, support, and data retention.",
      },
    ],
  },
  {
    slug: "help",
    title: "Notifications, privacy, security & getting help",
    description:
      "Notification preferences, cookies, safety, tickets, and contacting support.",
    icon: "help",
    subcategories: [
      {
        title: "Notifications",
        description: "Channels, categories, unsubscribe.",
      },
      {
        title: "Privacy & safety",
        description: "Cookies, data use, reporting, appeals.",
      },
      {
        title: "Getting help",
        description: "Tickets, contact options, and platform status.",
      },
    ],
  },
];
