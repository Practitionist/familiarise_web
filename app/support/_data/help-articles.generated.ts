// Generated from content/help by `npm run help:generate`; do not edit.
import type { SupportArticle } from "./support-content";

export const generatedHelpArticles: SupportArticle[] = [
  {
    slug: "how-to-sign-up",
    category: "getting-started",
    title: "How do I sign up and verify my email?",
    excerpt:
      "Create your account, verify your email address, and know what to do if the link expires.",
    updated: "September 2026",
    contactCategory: "general",
    related: ["getting-started/sign-in-and-password", "booking/session-types"],
    sections: [
      {
        heading: "Create your account",
        paragraphs: [
          "Choose Sign up and register with your email address and a password, or continue with a linked social account where offered. You will pick a role — consultee (learner) or consultant (expert) — and can complete a short onboarding profile afterwards.",
          "Onboarding saves as you go, so you can leave and return without losing progress.",
        ],
      },
      {
        heading: "Verify your email",
        paragraphs: [
          "We send a verification link to the address you registered with. Open it within its validity window to activate full access. If the link expired, sign in and request a new one from the verification banner.",
        ],
        list: [
          "Check spam and promotions folders before requesting a resend.",
          "Use the latest link — older links are invalidated when a new one is sent.",
          "Still nothing? Contact us with the exact email address you registered.",
        ],
      },
    ],
  },
  {
    slug: "sign-in-and-password",
    category: "getting-started",
    title: "I forgot my password — how do I sign back in?",
    excerpt:
      "Reset a forgotten password, change a known one, and fix common sign-in errors.",
    updated: "September 2026",
    contactCategory: "general",
    related: ["getting-started/how-to-sign-up", "getting-started/sso-sign-in"],
    sections: [
      {
        heading: "Reset a forgotten password",
        paragraphs: [
          "Choose Forgot password on the sign-in page, enter your account email, and follow the reset link we send. Links are single-use and time-limited — request a fresh one if yours expired.",
        ],
      },
      {
        heading: "Change a known password",
        paragraphs: [
          "Sign in, open Settings, and use Change password. You will need your current password to set a new one.",
        ],
      },
      {
        heading: "If sign-in still fails",
        paragraphs: [
          "The on-screen error message names the cause in most cases — for example an unverified email, a mistyped address, or a locked social-login link. If your work email redirects you to single sign-on instead, follow the SSO steps rather than a password reset.",
        ],
      },
    ],
  },
  {
    slug: "sign-in-again-at-checkout",
    category: "getting-started",
    title: "Why am I asked to sign in again to continue checkout?",
    excerpt:
      "Your booking selection is saved — sign in to continue exactly where you left off.",
    updated: "September 2026",
    contactCategory: "booking",
    related: ["booking/picking-slots", "payments/payment-methods-and-failures"],
    sections: [
      {
        heading: "Your selection is saved",
        paragraphs: [
          "Checkout requires a signed-in account so the booking, payment, and receipts attach to the right person. If your session expired mid-checkout, sign in when prompted — your selected expert, plan, and slots are preserved and you continue from the same step.",
        ],
      },
      {
        heading: "What to check",
        paragraphs: [
          "Use the same email you started checkout with; a different account will not see the saved selection. If slots show as unavailable after signing back in, another learner may have booked them first — pick the nearest available alternative.",
        ],
      },
    ],
  },
  {
    slug: "sso-sign-in",
    category: "getting-started",
    title: "How do I sign in with my organisation's SSO?",
    excerpt:
      "Use your work email, what each SSO error means, and when to ask your IT admin.",
    updated: "September 2026",
    contactCategory: "technical",
    related: [
      "organizations/sso-setup",
      "getting-started/sign-in-and-password",
    ],
    sections: [
      {
        heading: "Sign in with SSO",
        paragraphs: [
          "Enter your work email on the sign-in page. If your organisation enforces single sign-on for that domain, you are redirected to your identity provider to authenticate, then returned to Familiarise automatically.",
        ],
      },
      {
        heading: "Common errors",
        paragraphs: [
          "Most SSO failures name the fix on screen. A missing redirect or certificate message means your provider's configuration (such as the X.509 certificate) needs attention from your IT admin. A no-provider message means that email domain has no SSO configured — sign in with your password instead or ask your admin to set it up.",
        ],
        list: [
          "Sign-in did not redirect: provider certificate or settings invalid — contact your IT admin.",
          "No SSO provider for domain: use password sign-in or ask your admin to configure SSO.",
          "Certificate expiring: admins receive expiry alerts — rotate the certificate before it lapses.",
        ],
      },
    ],
  },
  {
    slug: "age-consent-delete-data",
    category: "getting-started",
    title: "Age requirements, consent, and deleting my data",
    excerpt:
      "Why you must be 18+, how consent works, and how to export or erase your data.",
    updated: "September 2026",
    contactCategory: "general",
    related: ["help/privacy-cookies-safety", "help/tickets-and-contact"],
    sections: [
      {
        heading: "You must be at least 18",
        paragraphs: [
          "Familiarise is an adult learning platform. You must be 18 or older to register, and your date of birth is checked at onboarding. Accounts that do not meet the age requirement cannot proceed.",
        ],
      },
      {
        heading: "Consent",
        paragraphs: [
          "By registering and booking you accept the Terms and Privacy Policy; we record when each consent was given. Withdrawing consent for essential processing blocks new bookings because we can no longer fulfil them.",
        ],
      },
      {
        heading: "Export or erase your data",
        paragraphs: [
          "You can request a copy of your data or request erasure from your account settings or by contacting support. Erasure removes your personal information while retaining records the law requires us to keep, such as invoices and payout records (typically 5–7 years under Indian tax law). Messages and bookings tied to other users may be anonymised rather than deleted.",
        ],
      },
    ],
  },
];
