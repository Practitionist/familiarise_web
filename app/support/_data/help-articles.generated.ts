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
          "Choose Sign up and register with your email address and a password, or continue with a linked social account where offered. You will pick a role — learner or expert — and can complete a short onboarding profile afterwards.",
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
    updated: "December 2026",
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
          "Sign in, open Settings, choose Account, and press Change next to Password. You will need your current password to set a new one.",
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
  {
    slug: "session-types",
    category: "booking",
    title: "What session types can I book?",
    excerpt:
      "One-to-one consultations, mentorships, classes, webinars, trials and digital products.",
    updated: "December 2026",
    contactCategory: "booking",
    related: ["booking/picking-slots", "payments/refunds-explained"],
    sections: [
      {
        heading: "What experts offer",
        paragraphs: [
          "Each has different scheduling, pricing, and cancellation rules, so check the listing before you pay.",
        ],
        list: [
          "1-on-1 consultation: a private session with one expert at a mutually agreed slot.",
          "Mentorship: ongoing mentoring over a period, with multiple sessions. You can cancel anytime: sessions not yet scheduled are refunded in full, scheduled ones by how much notice you give, and sessions already held are not refunded. If you moved a session yourself, the shortest notice you gave counts. An organisation that pays can set its own terms, which may refund less than the full price even for sessions not yet scheduled.",
          "Class: a structured group course with a fixed schedule and tiered cancellation deadlines.",
          "Webinar: a large live event or workshop, usually a single date and time.",
          "Trial: a short first session offered with a mentorship, free or paid. You can take one trial with each expert.",
          "Digital product: something you buy once and open from your Library. There is no session to book.",
        ],
      },
    ],
  },
  {
    slug: "picking-slots",
    category: "booking",
    title: "How do I pick slots? Why must sessions be consecutive?",
    excerpt:
      "Selecting slots, the consecutive-slot rule, and what “slot no longer available” means.",
    updated: "September 2026",
    contactCategory: "booking",
    related: ["booking/timezones", "booking/reschedule"],
    sections: [
      {
        heading: "Selecting slots",
        paragraphs: [
          "Listings that need scheduling show the expert's available times. Select the required number of slots, then continue to checkout. Availability combines the expert's weekly recurrence with any custom dates they added.",
        ],
      },
      {
        heading: "Why consecutive slots?",
        paragraphs: [
          "Some multi-session plans require back-to-back slots so the session runs uninterrupted. The picker guides you: it confirms when all required slots are selected and warns when there are not enough consecutive slots left. If you see “this slot is no longer available,” another learner booked it first — choose the nearest alternative.",
        ],
      },
    ],
  },
  {
    slug: "timezones",
    category: "booking",
    title: "How do timezones work when booking?",
    excerpt:
      "Scheduling timezone vs display timezone, and avoiding timezone mix-ups.",
    updated: "September 2026",
    contactCategory: "booking",
    related: ["booking/picking-slots", "experts/availability-and-pricing"],
    sections: [
      {
        heading: "One scheduling timezone per booking",
        paragraphs: [
          "Every booking is anchored to a single scheduling timezone so both sides mean the same moment. Slots are stored in UTC internally and shown in your browser's timezone.",
        ],
      },
      {
        heading: "Avoiding mix-ups",
        paragraphs: [
          "Double-check the timezone label beside each slot before paying, especially when travelling — your browser zone may differ from your home zone. Calendar invites and reminders use the same scheduled moment, so add them without converting manually. If a session time looks wrong, confirm your device timezone first, then contact support.",
        ],
      },
    ],
  },
  {
    slug: "reschedule",
    category: "booking",
    title: "How do I reschedule a session?",
    excerpt:
      "How often you can move a session, expert proposals, auto-confirmation, and withdrawing requests.",
    updated: "September 2026",
    contactCategory: "booking",
    related: ["booking/cancel-and-no-show", "booking/picking-slots"],
    sections: [
      {
        heading: "Requesting a reschedule",
        paragraphs: [
          "Open the booking from Appointments and choose Reschedule. You can move each one-to-one session up to 2 times, at no charge. If it starts within 24 hours, it moves only when the other person accepts a time you propose, and a trial cannot be moved that late. In some cases the expert's acceptance auto-confirms the new time.",
        ],
      },
      {
        heading: "Proposals and withdrawals",
        paragraphs: [
          "Either side can propose a new time; you will be notified to accept or decline. You can withdraw your pending request to restore the original booking. Only one active reschedule per appointment is allowed, so resolve or withdraw the current one before starting another.",
        ],
      },
    ],
  },
  {
    slug: "cancel-and-no-show",
    category: "booking",
    title: "Cancellations, refunds by session type, and no-shows",
    excerpt:
      "Refund percentages and deadlines, the cancellation preview, and what happens on a no-show.",
    updated: "December 2026",
    contactCategory: "booking",
    related: ["payments/refunds-explained", "booking/reschedule"],
    sections: [
      {
        heading: "Refund tiers (your booking's preview is binding)",
        paragraphs: [
          "Every booking snapshots its cancellation terms at purchase, so open the appointment and choose Cancel to see a live preview of your exact refund before confirming. As a guide, the platform default ladder is: 24 hours or more before — 100%; 2 to under 24 hours — 50%; under 2 hours — 0%. Organisation and program-specific policies may set different tiers, and the policy attached to your booking governs.",
        ],
        list: [
          "Mentorship: cancel anytime. Sessions not yet scheduled are refunded in full, scheduled sessions follow the ladder above for their own start time, and sessions already held are not refunded. If you moved a session yourself, the shortest notice you gave when moving it is the notice that counts. If your organisation paid, its own terms apply, and they can refund less than the full price even for sessions not yet scheduled.",
          "Expert-initiated cancellations always refund in full.",
        ],
      },
      {
        heading: "No-shows",
        paragraphs: [
          "If a session's host is absent for at least 15 minutes of the booked time, or for half of it on sessions shorter than 30 minutes, the session is voided. We tell both sides what we recorded, and apply it after a 48-hour window from our record, or sooner if you confirm it; if the call record is incomplete or the other side tells us otherwise, our team checks it first. For a one-to-one consultation, a host no-show is then refunded in full automatically. For a class, we first offer a free make-up session within 14 days. If you can't make it, choose \"Can't make it — refund this session\" on your booking before the make-up starts and that session is refunded; a make-up you miss without choosing is not refunded. If no make-up is scheduled within 14 days, that session is refunded automatically. A webinar has no make-up: its voided session is refunded automatically 14 days after we confirm the record. For mentorships, a voided session is returned to your plan's allowance instead, and any voided session that's still unused when your plan or billing cycle ends is refunded automatically. If you miss the session as the learner, no refund applies, but we tell you what we recorded, with 48 hours from our record to report it — and a link to the recording, when your plan records sessions — in case something on our side kept you out; support can review and correct the outcome if it was recorded incorrectly. Sessions held outside the platform are marked inconclusive and handled case by case — contact support with evidence.",
        ],
      },
    ],
  },
  {
    slug: "payment-methods-and-failures",
    category: "payments",
    title: "Which payment methods work, and why did my payment fail?",
    excerpt:
      "UPI, cards, netbanking, and wallets via Razorpay — plus failure fixes.",
    updated: "September 2026",
    contactCategory: "billing",
    related: [
      "payments/deducted-but-unconfirmed",
      "payments/payment-link-expired",
    ],
    sections: [
      {
        heading: "Supported methods",
        paragraphs: [
          "Checkout accepts UPI, credit and debit cards, netbanking, and wallets through Razorpay, including international cards. Prices are set by experts with the platform fee included in the displayed price, and INR is the default currency.",
        ],
      },
      {
        heading: "If your payment fails",
        paragraphs: [
          "The failure page explains the reason in most cases. Common fixes: retry with a different method, confirm UPI and card limits with your bank, and avoid closing the window while the gateway confirms. Do not pay twice for the same booking — check Appointments first, then contact support with the payment reference if money left your account.",
        ],
      },
    ],
  },
  {
    slug: "deducted-but-unconfirmed",
    category: "payments",
    title: "Money left my account but the booking is unconfirmed — what now?",
    excerpt:
      "Why the payment webhook is the authority, and the exact steps to recover.",
    updated: "September 2026",
    contactCategory: "billing",
    related: [
      "payments/payment-methods-and-failures",
      "payments/refunds-explained",
    ],
    sections: [
      {
        heading: "Do not pay again yet",
        paragraphs: [
          "Confirmation arrives via the payment gateway's secure callback, which can lag a failed-looking checkout page. Wait a few minutes, then check Appointments and your email for confirmation before retrying.",
        ],
      },
      {
        heading: "Recover step by step",
        paragraphs: [
          "If the booking is still unconfirmed after 30 minutes, open the failure page's support link or contact us with the payment ID, amount, time, and screenshots of the debit. Genuine deductions for unconfirmed bookings are reconciled to a refund — you will not lose the money.",
        ],
      },
    ],
  },
  {
    slug: "payment-link-expired",
    category: "payments",
    title: "My payment link expired — how do I get a new one?",
    excerpt:
      "The 24-hour payment window, reminders, and requesting a fresh link.",
    updated: "September 2026",
    contactCategory: "billing",
    related: ["payments/payment-methods-and-failures", "booking/picking-slots"],
    sections: [
      {
        heading: "The 24-hour window",
        paragraphs: [
          "Payment links for approved bookings stay valid for 24 hours. We send reminders before expiry, but an expired link cannot be revived for security reasons.",
        ],
      },
      {
        heading: "Get a fresh link",
        paragraphs: [
          "Contact the expert or support to re-issue the payment link, then complete payment promptly. Your slots may need re-confirmation if the expert's calendar changed meanwhile.",
        ],
      },
    ],
  },
  {
    slug: "refunds-explained",
    category: "payments",
    title: "How and when do refunds arrive?",
    excerpt:
      "How long it takes, status meanings, appeals, and how the refund amount is set.",
    updated: "December 2026",
    contactCategory: "billing",
    related: ["booking/cancel-and-no-show", "payments/gst-invoices"],
    sections: [
      {
        heading: "Timeline and destination",
        paragraphs: [
          "Refunds go only to the original payment method (UPI refunds return to the same UPI ID, card refunds to the same card). Once we send a refund, it reaches your card or UPI in 5–7 working days. The refund is the percentage of the amount you paid (GST included) that your booking's cancellation terms allow, shown in the cancel dialog before you confirm; Familiarise does not deduct the platform fee or the payment gateway's charges from it. For example, if you paid ₹1,180 (₹1,000 plus 18% GST) and the terms give 50%, you receive ₹590.",
        ],
      },
      {
        heading: "Statuses and appeals",
        paragraphs: [
          "Track your refund as Pending review, Approved, Processing, Completed, or Rejected. If rejected, you can appeal within 7 days with supporting documents; re-evaluation typically takes up to 5 days. Full details are on the Cancellation & Refund Policy page, which governs in case of any difference.",
        ],
        list: [
          "Pending review: your request is queued.",
          "Approved / Processing: money is on its way through the gateway and bank.",
          "Completed: the refund has left our side — check your statement.",
          "Rejected: reason shown — appeal within 7 days.",
        ],
      },
    ],
  },
  {
    slug: "referral-credits",
    category: "payments",
    title: "How do referral credits and discounts work?",
    excerpt:
      "Earning, minimums, expiry, FIFO use — and why credits come back on refund.",
    updated: "September 2026",
    contactCategory: "billing",
    related: ["payments/refunds-explained", "getting-started/how-to-sign-up"],
    sections: [
      {
        heading: "Earning and using credits",
        paragraphs: [
          "A friend who joins through your link gets a discount on their first booking of up to 20%, at most ₹300, taken off the price before tax. The discount is limited by the platform's fee on that booking, so it is often less. You earn up to ₹300 of credit after your friend's first paid session has taken place and its refund window has passed; if that booking is refunded or charged back, the credit is cancelled.",
          "Credit applies automatically at checkout on orders of ₹500 or more, oldest-expiring first, and can cover up to 20% of a booking (less on an expert's own-link bookings). Together with any discount, it never exceeds the platform's fee on that booking. Credit expires 90 days after it becomes spendable, is INR-only and cannot be withdrawn or transferred.",
          "Your referral link is on the Invite & earn page of your dashboard. A referral counts when the person you invited makes their first paid booking within 30 days of signing up; a sign-up alone earns nothing.",
        ],
      },
      {
        heading: "Refunds and missing credits",
        paragraphs: [
          "When a booking paid partly with credits is refunded, consumed credits are restored unless they already expired. If your balance shows zero unexpectedly, it is usually a failed fetch rather than lost credits — refresh, and contact support only if the balance stays wrong after a minute.",
        ],
      },
    ],
  },
  {
    slug: "gst-invoices",
    category: "payments",
    title: "Where is my GST invoice? What about chargebacks?",
    excerpt:
      "Downloading invoices and credit notes, billing state, and why chargebacks risk suspension.",
    updated: "October 2026",
    contactCategory: "billing",
    related: [
      "payments/refunds-explained",
      "organizations/wallet-invoice-billing",
    ],
    sections: [
      {
        heading: "Invoices and credit notes",
        paragraphs: [
          "Download your GST invoice from the payment record in your dashboard. Set your billing state correctly at checkout so the invoice splits CGST/SGST (same state) or IGST (different state) properly. Refunds that adjust tax generate a credit note against the same invoice.",
        ],
      },
      {
        heading: "Do not charge back first",
        paragraphs: [
          "Report a problem before asking your bank to reverse a charge. A chargeback (payment dispute) freezes the amount on both sides, blocks cancelling or rescheduling a one-to-one booking while the chargeback is open, holds back any refund on that payment until the bank decides, and may lead to account suspension. On a plan, the sessions already booked go back to the plan and none can be booked until the bank decides: if the bank decides for us the plan resumes and its end date moves out by the time it was paused, and if it decides for you the plan ends. On a class or webinar, your seat is paused and you can't join sessions until the bank decides; if it decides for you, the seat ends. When a plan or a seat ends this way, we refund any sessions not yet delivered that the bank has not already returned to you. We usually fix billing problems faster than banks do.",
        ],
      },
    ],
  },
  {
    slug: "how-to-join",
    category: "video",
    title: "How do I join my video session?",
    excerpt:
      "Joining from your dashboard or email, the lobby check, and permissions.",
    updated: "December 2026",
    contactCategory: "technical",
    related: ["video/join-errors", "video/dropped-call"],
    sections: [
      {
        heading: "Join from your booking",
        paragraphs: [
          "Open the booking in Appointments shortly before start time and choose Join. Before you join you see your camera preview, buttons for your microphone and camera, a meter that shows we can hear you, and lists to pick your camera, microphone and speakers. Then press Join now.",
        ],
      },
      {
        heading: "In the room",
        paragraphs: [
          "The buttons sit in one bar at the bottom, each with its name: your microphone, camera and screen sharing on the left, then chat, questions, people, more and leave. On a phone, the less used ones are under More. To tell us something is wrong during a call, choose More, then Report a problem.",
          "In a webinar or class you join to listen and watch. Press Raise hand to ask to speak.",
        ],
      },
      {
        heading: "Device tips",
        paragraphs: [
          "Use a current Chrome, Edge, Firefox, or Safari on a stable connection. Allow camera and microphone when the browser asks — you can keep the camera off and still participate with audio. Join links are personal; do not share yours.",
        ],
      },
    ],
  },
  {
    slug: "join-errors",
    category: "video",
    title: "I can’t get into my session. What do I do?",
    excerpt: "What each join error means and the fix for each.",
    updated: "December 2026",
    contactCategory: "technical",
    related: ["video/how-to-join", "booking/cancel-and-no-show"],
    sections: [
      {
        heading: "Match the message",
        paragraphs: [
          "Each message points at a different cause, so match yours before retrying.",
        ],
        list: [
          '"You need to be logged in to join this meeting": sign in with the account that made the booking, then open the link again.',
          '"The room opens at …": you are early. The page shows when the session is and moves on by itself. You can also press Check again.',
          '"This session has ended": the room is closed. Check Appointments for the booking\'s status. The host can sometimes reopen the room.',
          '"We couldn\'t find this session": the link does not match a session. Open the session from Appointments instead.',
          '"We can\'t let you in": the line under it gives the reason. Often you are signed in with a different account from the one that holds the booking, so choose Use another account.',
          '"We need your yes for live video": we need your consent before you can join. Press Agree and continue.',
          '"We couldn\'t get you in": press Try again, check your connection, allow the camera and microphone, and try a supported browser. If it keeps happening, choose Get help.',
          '"This session is full": if you are already in it on another phone or computer, close it there and try again.',
          '"Video isn\'t answering right now": the video service is having trouble. The page retries by itself.',
          '"Joining is paused for maintenance": we are doing some work. Try again in a little while.',
        ],
      },
    ],
  },
  {
    slug: "dropped-call",
    category: "video",
    title: "My call dropped — how do I rejoin?",
    excerpt: "Offline and reconnecting messages, Join again, and your camera.",
    updated: "December 2026",
    contactCategory: "technical",
    related: ["video/how-to-join", "recordings/finding-recordings"],
    sections: [
      {
        heading: "Rejoin, don't panic",
        paragraphs: [
          "Brief drops reconnect automatically. If you see Join again, choose it — your previous microphone and camera state is restored, and the camera is never forced on. A message saying your device is offline means your own connection is down: check Wi-Fi or mobile data first. If your connection is weak, choose Use less data to keep the sound steady.",
        ],
      },
      {
        heading: "If you cannot get back in",
        paragraphs: [
          "Refresh the meeting page once, then rejoin from Appointments. If the session ended while you were away, attendance records still show your partial presence, which support can verify for refund or reschedule decisions.",
        ],
      },
    ],
  },
  {
    slug: "recording-consent",
    category: "video",
    title: "Will my session be recorded? Can I decline?",
    excerpt:
      "Nobody is recorded without their own yes. You can always join, and change your answer.",
    updated: "December 2026",
    contactCategory: "technical",
    related: ["recordings/finding-recordings", "recordings/recording-expiry"],
    sections: [
      {
        heading: "1-on-1 sessions",
        paragraphs: [
          "Your expert can record only if you choose Allow recording before joining or during the call. If you choose Don't record me, or do not answer, you can still join and nothing is recorded.",
          "You can choose Stop recording me at any time in the call. The recording stops for everyone, everything captured so far is discarded, and the session can't be recorded again.",
          "If your organisation's session has two hosts, each host is asked as well. A host who says no is muted while the recording runs, and your recording is kept.",
        ],
      },
      {
        heading: "Group sessions, classes, webinars",
        paragraphs: [
          "If you only watch, you are not heard or seen in the recording, whatever you answer. If you ask to speak, you are asked to allow recording first, because your voice and video can then be part of it.",
          "Hosts and speakers are asked too. The recording starts once each of them in the room has allowed it, and one who joins later can't be heard until they allow it. If you stop being recorded during the session, you go off the stage and the recording continues without you. What was recorded earlier is kept.",
          "An extra session that your host adds to a class or a mentorship follows the same rules: it can be recorded only when the class or mentorship is, and only with the same answers.",
        ],
      },
    ],
  },
  {
    slug: "session-chat",
    category: "video",
    title: "Where is the chat during and after my session?",
    excerpt: "In-call chat, post-session access, and retention windows.",
    updated: "December 2026",
    contactCategory: "technical",
    related: ["recordings/class-materials", "video/dropped-call"],
    sections: [
      {
        heading: "During and after",
        paragraphs: [
          "In the room, choose Chat in the bar at the bottom. It opens beside the picture. Each session has its own chat channel for links, notes, and follow-ups shared during the call. The channel stays available after the session so you can retrieve what was posted.",
        ],
      },
      {
        heading: "Retention",
        paragraphs: [
          "Chat history is kept for up to a year (shorter for some organisation plans), while recordings expire sooner. Save anything important promptly rather than relying on long-term access.",
        ],
      },
    ],
  },
  {
    slug: "finding-recordings",
    category: "recordings",
    title: "Where are my session recordings?",
    excerpt:
      "Finding recordings in your dashboard and what “processing” means.",
    updated: "December 2026",
    contactCategory: "technical",
    related: ["video/recording-consent", "recordings/recording-expiry"],
    sections: [
      {
        heading: "Open your recordings",
        paragraphs: [
          "Recordings appear under the appointment and on your Recordings page once published. A “processing” state right after the session is normal — encoding takes time, so wait before reporting it missing.",
        ],
      },
      {
        heading: "If a recording never appears",
        paragraphs: [
          "First confirm recording was consented and enabled for that session (declined 1-on-1 sessions are never recorded). If an expected recording is still missing well after the session, contact support with the appointment date and expert name.",
          "Experts can also press Check for new ones on their Recordings page, which checks the video provider for recordings that have not been linked to their session yet.",
        ],
      },
    ],
  },
  {
    slug: "replay-purchase",
    category: "recordings",
    title: "Can I buy a replay of a past class or webinar?",
    excerpt: "How recording purchases work and who can watch.",
    updated: "September 2026",
    contactCategory: "booking",
    related: ["recordings/finding-recordings", "booking/session-types"],
    sections: [
      {
        heading: "Buying a replay",
        paragraphs: [
          "Experts may list recordings of past classes and webinars for purchase. Buying a replay gives your account viewing access without attending live — find purchasable replays on the expert's page or the recordings catalogue.",
        ],
      },
    ],
  },
  {
    slug: "recording-expiry",
    category: "recordings",
    title: "How long do recordings stay available?",
    excerpt:
      "How long each kind of recording is kept, and saving what matters.",
    updated: "December 2026",
    contactCategory: "general",
    related: ["recordings/finding-recordings", "video/session-chat"],
    sections: [
      {
        heading: "How long we keep them",
        paragraphs: [
          "One-to-one recordings are kept for 90 days after the session, and mentorship recordings for 90 days after the mentorship ends. Class recordings are kept for 365 days after the last session, and webinar recordings for 365 days after the webinar. Trials aren’t recorded. An organisation can set a shorter period. Expiring recordings may be transferred or flagged before removal — download or save anything you need well before expiry.",
        ],
        list: [
          "Watch or download important recordings within the first weeks.",
          "Do not treat recordings as permanent storage.",
          "Organisation learners: your admin's retention setting governs your access.",
        ],
      },
    ],
  },
  {
    slug: "uploading-documents",
    category: "recordings",
    title: "How do I share documents for expert review?",
    excerpt:
      "Upload limits, formats, and what reviewed and deleted states mean.",
    updated: "September 2026",
    contactCategory: "technical",
    related: ["recordings/class-materials", "booking/session-types"],
    sections: [
      {
        heading: "Uploading",
        paragraphs: [
          "Attach resumes, portfolios, or assignments to the appointment from your dashboard before the session. Keep files within the stated size and count limits and prefer common formats (PDF, DOC, images) so the expert can open them.",
        ],
      },
      {
        heading: "Review states",
        paragraphs: [
          "A reviewed marker means the expert opened your file; deleted files show as a tombstone and cannot be restored. Upload replacements as new files rather than editing in place.",
        ],
      },
    ],
  },
  {
    slug: "class-materials",
    category: "recordings",
    title: "Where are class handouts and pre-reads?",
    excerpt: "Finding resources, plan materials, and organisation handouts.",
    updated: "September 2026",
    contactCategory: "booking",
    related: ["recordings/uploading-documents", "booking/session-types"],
    sections: [
      {
        heading: "Check the Resources area",
        paragraphs: [
          "Classes and programs publish handouts, slides, and pre-reads under the appointment or program Resources section. Organisation-sponsored programs may mirror shared plan materials from the organisation library.",
        ],
        list: [
          "Look under Resources on the appointment or program page.",
          "Pre-reads usually appear before the first session; slides after each session.",
          "Missing something the expert promised? Message them or contact support.",
        ],
      },
    ],
  },
  {
    slug: "become-expert",
    category: "experts",
    title: "How do I become an expert? What if verification is rejected?",
    excerpt:
      "Verification documents, review, and how to resubmit after rejection.",
    updated: "September 2026",
    contactCategory: "expert",
    related: ["experts/availability-and-pricing", "experts/reviews-feedback"],
    sections: [
      {
        heading: "Apply and verify",
        paragraphs: [
          "Apply from Become an expert with your profile, credentials, and identity or qualification documents. Each document is reviewed individually, and approval unlocks publishing offerings.",
        ],
      },
      {
        heading: "If rejected",
        paragraphs: [
          "A rejection names the reason per document — for example an unreadable scan or a mismatched name. Fix exactly what is flagged and resubmit; unrelated approved documents stay approved.",
        ],
      },
    ],
  },
  {
    slug: "availability-and-pricing",
    category: "experts",
    title: "How do I set availability and prices?",
    excerpt:
      "Weekly vs custom slots, pricing, and what narrowing availability does.",
    updated: "September 2026",
    contactCategory: "expert",
    related: ["experts/booking-requests", "booking/picking-slots"],
    sections: [
      {
        heading: "Weekly and custom availability",
        paragraphs: [
          "Set recurring weekly hours for your normal schedule and add custom dates for exceptions. Set per-plan pricing in INR; the displayed price includes the platform fee. Keep your calendar current — stale availability creates bookings you must then reject or reschedule.",
        ],
      },
      {
        heading: "Narrowing availability",
        paragraphs: [
          "Removing hours flags your upcoming uncovered sessions so you can re-allocate or contact affected learners early. Never narrow availability to dodge an existing booking — cancel or reschedule it properly instead.",
        ],
      },
    ],
  },
  {
    slug: "booking-requests",
    category: "experts",
    title: "How do I handle booking requests?",
    excerpt: "Approve, reject, or set the times, and what rejection triggers.",
    updated: "September 2026",
    contactCategory: "expert",
    related: ["experts/availability-and-pricing", "booking/reschedule"],
    sections: [
      {
        heading: "The requests inbox",
        paragraphs: [
          "Bookings needing your confirmation appear in your Requests inbox with the learner's details and proposed times. Approve to confirm, allocate specific slots where the plan requires it, or reject to decline.",
        ],
      },
      {
        heading: "Rejection refunds automatically",
        paragraphs: [
          "Rejecting a pending request triggers an automatic refund of the full refundable amount to the learner — no separate action needed. The exact split follows the Cancellation & Refund Policy. Respond before requests expire so learners are not left waiting.",
        ],
      },
    ],
  },
  {
    slug: "payouts",
    category: "experts",
    title: "When and how do I get paid?",
    excerpt:
      "Weekly Tuesday payouts, holds, bank setup, TDS, and bank-return errors.",
    updated: "December 2026",
    contactCategory: "expert",
    related: ["experts/booking-requests", "payments/gst-invoices"],
    sections: [
      {
        heading: "Payout rhythm",
        paragraphs: [
          "Earnings move through Pending (until the hold ends), Available, and Paid out. Your available balance goes out every Tuesday to your registered bank account, net of TDS deducted under section 194-O. You can also use Get paid now once a day. Add your bank details in payout settings; payouts begin once they are verified.",
        ],
      },
      {
        heading: "Hold periods and the minimum payout",
        paragraphs: [
          "Each earning is held for a short period after the later of the payment and the end of the session, so a cancellation or refund can still be settled. The hold is 48 hours for consultations and webinars, and 7 days for mentorships and classes. A mentorship pays for each week and a class for each session, so you do not wait for the whole plan or class. Moving a session moves its release date with it.",
          "A payout is sent once your available balance reaches ₹250. Smaller balances stay available and join the next payout. An earning marked Refunded was returned to the learner after a cancellation and is not paid out. On bookings you sell yourself, Familiarise keeps a 20% platform fee; sessions an organisation pays for follow that organisation's agreement.",
        ],
      },
      {
        heading: "Bank errors and eligibility",
        paragraphs: [
          "A “returned by your bank” or “rejected transfer” status means your bank refused the credit — verify account number, IFSC, and name match, then re-trigger. Payouts are currently India-only; experts outside India cannot receive bank payouts yet.",
        ],
      },
    ],
  },
  {
    slug: "reviews-feedback",
    category: "experts",
    title: "How do reviews and private feedback work? Can I reply?",
    excerpt:
      "Public reviews vs private 1–5 ratings, replies, and low-score handling.",
    updated: "December 2026",
    contactCategory: "expert",
    related: ["experts/become-expert", "booking/cancel-and-no-show"],
    sections: [
      {
        heading: "Two feedback channels",
        paragraphs: [
          "Learners can leave a public written review and a private 1–5 rating per appointment. Your public score comes from written reviews of paid sessions. A private rating never changes it. You can reply to public reviews — a calm, specific response helps future learners.",
        ],
      },
      {
        heading: "Unfair scores",
        paragraphs: [
          "A low review can carry a cause (for example scheduling or technical issues). A review caused by a proven platform fault can be left out of your score after we check it — contact support with the appointment reference instead of asking the learner to change it.",
        ],
      },
    ],
  },
  {
    slug: "expert-profile",
    category: "experts",
    title: "How do I set up my expert profile?",
    excerpt:
      "Your expertise, headline, background, and credentials — and where each one lives.",
    updated: "September 2026",
    contactCategory: "expert",
    related: ["experts/become-expert", "experts/create-offerings"],
    sections: [
      {
        heading: "Profile",
        paragraphs: [
          "Open Settings and choose Profile. Pick your field of expertise, then add specialties and skills so learners searching for a topic can find you. Your headline, professional summary, years of experience, mentoring style, and an optional video introduction make up the story on your public page, and the languages you speak help learners choose.",
        ],
      },
      {
        heading: "Experience, education, and verification",
        paragraphs: [
          "Settings › Experience & education holds your work history, education, certifications, and achievements. Settings › Verification is where you upload the documents that let you publish offerings; each document is reviewed on its own.",
        ],
      },
    ],
  },
  {
    slug: "create-offerings",
    category: "experts",
    title: "How do I create, publish, and duplicate offerings?",
    excerpt:
      "The four offering types, drafts, publishing, duplicating, archiving, and deleting.",
    updated: "September 2026",
    contactCategory: "expert",
    related: ["booking/session-types", "experts/availability-and-pricing"],
    sections: [
      {
        heading: "Create and publish",
        paragraphs: [
          "Open any Sell page, choose New, and pick a 1-on-1 consultation, a mentorship, a webinar, or a class. Each editor asks for a title, description, topics, learning outcomes, prerequisites, who it is for, what is included, and a price, plus the scheduling details its type needs.",
          "Save draft keeps an offering private while you work on it: drafts never appear on your public page. Publish makes it bookable. A published consultation or mentorship can be taken back to draft, while a published webinar or class cannot.",
        ],
      },
      {
        heading: "Duplicate, archive, or delete",
        paragraphs: [
          "Duplicate opens a new draft prefilled from an existing offering, so a variation takes minutes. Delete is offered only for an offering nobody has booked or paid for; once there is booking history, archive it instead, which hides it from new learners and keeps the history intact.",
        ],
      },
    ],
  },
  {
    slug: "trial-sessions",
    category: "experts",
    title: "How do trial sessions work?",
    excerpt:
      "Offering a trial on a mentorship, how learners book it, and what happens after.",
    updated: "November 2026",
    contactCategory: "expert",
    related: ["experts/booking-requests", "experts/create-offerings"],
    sections: [
      {
        heading: "Offering a trial",
        paragraphs: [
          "Trials belong to mentorship plans. In the mentorship editor, turn on Offer a trial session, choose a length between 15 and 120 minutes, and set a trial price in whole rupees. A small price usually means fewer no-shows, but ₹0 makes the trial free.",
        ],
      },
      {
        heading: "How learners book a trial",
        paragraphs: [
          "Learners pick a trial time from your open hours on your public page. A free trial is confirmed at once. A paid trial holds the time while the learner pays and is confirmed when the payment goes through. Either way it then shows in your Appointments. Each learner can take one trial with you.",
          "Each side can move a trial once, at least 24 hours before it starts. If you cancel a confirmed trial, the learner is refunded in full and the cancellation counts against your reliability.",
        ],
      },
      {
        heading: "After the trial",
        paragraphs: [
          "Once the trial is held, the learner can subscribe to the plan from your page. A trial that leads to a mentorship is marked as converted.",
        ],
      },
    ],
  },
  {
    slug: "collaborations",
    category: "experts",
    title: "How do collaborations and revenue sharing work?",
    excerpt:
      "Co-delivering webinars and classes with other experts, their roles, and how revenue is split.",
    updated: "September 2026",
    contactCategory: "expert",
    related: ["experts/create-offerings", "experts/payouts"],
    sections: [
      {
        heading: "Inviting collaborators",
        paragraphs: [
          "The host of a webinar or class can invite other experts to deliver it with them. Invitations you send and receive live under Inbox › Collaborations, where each invited expert accepts or declines.",
        ],
      },
      {
        heading: "Roles",
        paragraphs: [
          "Each collaborator has a role. A co-host or co-instructor presents: they see the attendee list and hold host controls during the session, and each plan has one such presenter. The other roles — moderator, guest speaker, technical support, teaching assistant, guest lecturer, and content creator — help deliver the session without those controls.",
        ],
      },
      {
        heading: "Revenue sharing",
        paragraphs: [
          "The host sets each collaborator's percentage when inviting them. Shares are taken from the expert portion of each sale, after the platform fee, and only collaborators who have accepted are paid. The host always keeps at least 10%, so collaborator shares on one plan can add up to 90% at most.",
        ],
      },
    ],
  },
  {
    slug: "document-reviews",
    category: "experts",
    title: "How do I review documents learners share with me?",
    excerpt:
      "The Documents page, review statuses, and sending a response document.",
    updated: "September 2026",
    contactCategory: "expert",
    related: ["recordings/uploading-documents", "experts/booking-requests"],
    sections: [
      {
        heading: "Reviewing a document",
        paragraphs: [
          "Documents that learners attach to their sessions with you appear on your Documents page. Open one, add review notes, and set its status: Pending, In review, Approved, Rejected, or Needs revision. You can update several documents at once.",
        ],
      },
      {
        heading: "Sending a response",
        paragraphs: [
          "Use Upload Response to send back an annotated copy, written feedback, or extra material, up to 10 MB per file. The response is linked to the learner's document and shared on the same session.",
        ],
      },
    ],
  },
  {
    slug: "sponsor-vs-host",
    category: "organizations",
    title: "Sponsor vs host vs hybrid — which model fits us?",
    excerpt:
      "Buyer, provider, and hybrid roles; credit pools vs licensed seats.",
    updated: "September 2026",
    contactCategory: "enterprise",
    related: [
      "organizations/wallet-invoice-billing",
      "organizations/members-roles",
    ],
    sections: [
      {
        heading: "The three postures",
        paragraphs: [
          "Organisations can sponsor learning (fund members' bookings), host learning (provide experts and programs), or do both as a hybrid. Sponsors choose between credit pools (shared balance drawn down per booking) and licensed seats (named members with program access).",
        ],
      },
      {
        heading: "Choosing",
        paragraphs: [
          "Pick credit pools for flexible, pay-as-you-go teams and licensed seats for fixed cohorts with structured programs. Talk to sales for a walkthrough against your headcount and budget cycle.",
        ],
      },
    ],
  },
  {
    slug: "wallet-invoice-billing",
    category: "organizations",
    title: "How do org wallet, invoices, and overages work?",
    excerpt:
      "Wallet top-ups, invoice terms, low-balance and overdue alerts, overages.",
    updated: "September 2026",
    contactCategory: "enterprise",
    related: ["organizations/sponsor-vs-host", "payments/gst-invoices"],
    sections: [
      {
        heading: "Funding rails",
        paragraphs: [
          "Members can book against the organisation wallet, a program license, or an invoice arrangement depending on your contract. Admins get low-balance, overage-due, invoice-overdue, and payout-failed alerts — keep billing and escalation contacts current so notices reach the right people.",
        ],
      },
      {
        heading: "Overages and overdue invoices",
        paragraphs: [
          "Usage beyond the wallet or seat pack accrues as overage under your contract terms (some plans block overage bookings outright). Overdue invoices can pause sponsored bookings until settled — clear them promptly to avoid learner disruption.",
        ],
      },
    ],
  },
  {
    slug: "members-roles",
    category: "organizations",
    title: "How do invites, roles, and verification work?",
    excerpt:
      "Invite tokens, owner vs billing admin, and the verification lifecycle.",
    updated: "September 2026",
    contactCategory: "enterprise",
    related: ["organizations/sso-setup", "getting-started/sso-sign-in"],
    sections: [
      {
        heading: "Invites and roles",
        paragraphs: [
          "Admins invite members by email; recipients accept through the invite link to join the workspace. Owners manage everything, while billing admins handle invoices and payments only — they cannot change SSO settings or manage members.",
        ],
      },
      {
        heading: "Verification",
        paragraphs: [
          "New organisations pass verification before sponsoring at scale. If verification is rejected, the notice names what to fix — correct it and resubmit rather than creating a duplicate organisation.",
        ],
      },
    ],
  },
  {
    slug: "sso-setup",
    category: "organizations",
    title: "How do we set up OIDC SSO?",
    excerpt: "Domain claims and OIDC provider setup.",
    updated: "December 2026",
    contactCategory: "enterprise",
    related: ["organizations/members-roles", "getting-started/sso-sign-in"],
    sections: [
      {
        heading: "Setup path",
        paragraphs: [
          "An owner of the organisation does this under Settings, Domains and sign-in, in this order.",
        ],
        list: [
          "Add your email domain and publish the DNS record we show. A domain that you have proved cannot be claimed by another organisation.",
          "Create a web application for OpenID Connect (OIDC) in your sign-in service, such as Okta, Microsoft Entra or Google Workspace.",
          "Add it to Familiarise with its issuer, client ID, client secret and discovery address. Then choose Copy setup address and enter that address as the redirect URI in your sign-in service.",
          "We check it and email the owners when it is ready.",
          "Sign in with it once as an owner. After that you can make work accounts the only way in.",
        ],
      },
      {
        heading: "Who joins",
        paragraphs: [
          "People who sign in this way for the first time join as learners, unless an invitation gives them another role.",
        ],
      },
      {
        heading: "Microsoft Entra",
        paragraphs: [
          "Add the optional claims email and xms_edov to the ID token, and verify your domain in Entra. Without them we cannot tell that an email address is yours, and the sign-in is refused.",
        ],
      },
    ],
  },
  {
    slug: "org-support-retention",
    category: "organizations",
    title: "Org support queues, activity, and data retention",
    excerpt:
      "Sponsorship billing questions, admin visibility, recording and chat retention.",
    updated: "December 2026",
    contactCategory: "enterprise",
    related: [
      "organizations/wallet-invoice-billing",
      "recordings/recording-expiry",
    ],
    sections: [
      {
        heading: "Support and visibility",
        paragraphs: [
          "Booking issues tied to sponsored members route through dedicated queues (sponsorship billing, session concerns raised by admins) so your admins and our team see the same request. Admins can track program activity, assignments, and member bookings from the organisation workspace. Admins never see members' chat messages, even when our team reviews a sponsored session.",
        ],
      },
      {
        heading: "Retention knobs",
        paragraphs: [
          "Your plan sets recording retention (by default 90 days for one-to-one and mentorship recordings, and 365 days for classes and webinars) and chat retention (up to a year). Shorter windows reduce storage and compliance surface but give learners less time to revisit — choose deliberately and tell members where to save critical takeaways.",
        ],
      },
    ],
  },
  {
    slug: "notification-preferences",
    category: "help",
    title: "How do I control notifications?",
    excerpt:
      "In-app vs email, per-category switches, optional notifications, and what always arrives.",
    updated: "November 2026",
    contactCategory: "general",
    related: ["help/unsubscribe-cookies"],
    sections: [
      {
        heading: "Your preference panel",
        paragraphs: [
          "Open Settings › Notifications, or the Notification settings link at the foot of the bell. The Optional notifications switch (the master switch) pauses optional emails and every in-app notification; the category switches fine-tune each stream, and you only see the categories your account can receive. Organisation categories appear when you belong to an organisation, and experts also see email quiet hours for their planning reminders.",
        ],
      },
      {
        heading: "What always arrives",
        paragraphs: [
          "Some notices are required and ignore these switches. In the bell and by email: account, security, verification and moderation notices, and the changes someone else makes to your booking (your expert, host or our staff cancelling it and the refund that follows, a declined request, a proposed new time, the original time coming back when a proposal lapses, a move that confirmed automatically, a class or webinar time change, a host removing your seat, a refund for a class session the host missed). By email only: payment receipts, and invitations or decisions you must act on. Reminders, your own booking changes, other refunds, payouts, support replies and announcements are optional and follow your switches.",
        ],
      },
      {
        heading: "Organisation workspaces",
        paragraphs: [
          "A workspace operator uses the same panel, under Workspace settings › Notifications. Its In-app and Email switches are the only channel controls for that account; there is no separate workspace setting.",
        ],
      },
    ],
  },
  {
    slug: "unsubscribe-cookies",
    category: "help",
    title: "How do I unsubscribe or manage cookies?",
    excerpt:
      "Email unsubscribe, the newsletter and marketing consent, and why there is no cookie banner.",
    updated: "December 2026",
    contactCategory: "general",
    related: [
      "help/notification-preferences",
      "getting-started/age-consent-delete-data",
    ],
    sections: [
      {
        heading: "Unsubscribe",
        paragraphs: [
          'Every optional email carries an unsubscribe link. It turns off one kind of notification, the kind that email belongs to, and the page names it before you confirm. The in-app alerts of that kind stop too. Required emails, such as security notices and payment receipts, still arrive. Changed your mind? Choose "Turn them back on" on the confirmation page. You can manage each category from notification preferences.',
        ],
      },
      {
        heading: "Newsletter and marketing emails",
        paragraphs: [
          "Marketing emails and the newsletter follow one choice: Marketing emails in Settings › Account › Data consent & privacy rights. Giving that consent subscribes your account's email address to the newsletter without a confirmation email; withdrawing it unsubscribes you. The unsubscribe link in a newsletter stops it at once and also withdraws that consent for your account. The notification settings have no separate marketing switch.",
        ],
      },
      {
        heading: "Cookies",
        paragraphs: [
          "Familiarise uses only essential cookies, the ones that keep you signed in, protect forms and complete checkout, so there is no cookie banner and nothing to switch on or off. No analytics or advertising script runs on the site. If one is ever added, we will ask for your consent before it runs.",
        ],
      },
    ],
  },
  {
    slug: "privacy-cookies-safety",
    category: "help",
    title: "How is my data used? How do I report someone?",
    excerpt:
      "Data sharing basics, reporting users or content, and ban appeals.",
    updated: "October 2026",
    contactCategory: "general",
    related: [
      "getting-started/age-consent-delete-data",
      "help/how-we-review-messages",
      "help/tickets-and-contact",
    ],
    sections: [
      {
        heading: "Data use",
        paragraphs: [
          "We process your data to run the marketplace — accounts, bookings, payments (via Razorpay), and video (via Stream) — as described in the Privacy Policy. Payment and video providers receive only what they need to complete their function.",
          'Chat is checked automatically for fraud and safety, and our support team may read a booking\'s chat when it is reported or has a support case. "How and why we review messages" explains when and how.',
        ],
      },
      {
        heading: "Reporting and appeals",
        paragraphs: [
          "Report abusive users, inappropriate content, or poor session conduct from the relevant page, use Report Message in chat, or contact support with links and timestamps. Banned or suspended accounts receive the reason by email; reply with counter-evidence to appeal. Do not open a duplicate account to evade a ban — it harms your appeal.",
        ],
      },
    ],
  },
  {
    slug: "how-we-review-messages",
    category: "help",
    title: "How and why we review messages",
    excerpt:
      "What we check automatically, when a person reads your messages, who can see what, and how to appeal.",
    updated: "October 2026",
    contactCategory: "general",
    related: ["help/report-a-problem", "help/privacy-cookies-safety"],
    sections: [
      {
        heading: "Why we review messages",
        paragraphs: [
          "In-app chat helps learners and experts plan and run sessions. We review messages only for a few named reasons: to stop fraud and scams, to keep payments on Familiarise, to keep people safe, to resolve problems that are reported to us, and when the law requires it. The Privacy Policy (section 3.6) and Terms (section 12) set this out formally.",
        ],
      },
      {
        heading: "What we check automatically",
        paragraphs: [
          'Our systems may scan chat for signs of trouble. If a message matches, you may see a reminder in the chat, such as "Pay only on Familiarise; you are protected only here." Before a booking is confirmed, we may block a message that shares contact details.',
          "An automated match never leads to a penalty by itself. A person on our team checks it first.",
        ],
        list: [
          "Signs of fraud or a scam, such as fake payment links.",
          "Requests to pay outside Familiarise (for example by UPI, bank transfer or another app).",
          "Phone numbers, email addresses, social media handles, UPI IDs or payment links shared before a booking.",
          "Safety risks such as threats or harassment.",
        ],
      },
      {
        heading: "When a person reads your messages",
        paragraphs: [
          "A member of the Familiarise support team reads a booking's chat only when someone reports a message or the booking, or when the booking has an open support case. They see that booking's chat only, and only for that case. In a group session, they see only the messages of the people involved in the report. Every access is linked to the case and logged.",
          "We may also disclose messages when Indian law requires it, for example under a valid court or government order.",
        ],
      },
      {
        heading: "Who can see what",
        paragraphs: [
          "Here is who can see your messages and recordings, and when.",
        ],
        list: [
          "People in the booking: they see the chat as usual.",
          "Familiarise support staff: only as described above, linked to a case and logged.",
          "Organisation admins (sponsored sessions): never your messages. They may see a record that our team reviewed a sponsored session.",
          "Recordings: support staff can see details such as date and length. Only a Familiarise administrator can play a recording, for a specific case or report, and every playback is logged.",
        ],
      },
      {
        heading: "When Familiarise Support joins a chat",
        paragraphs: [
          'If evidence in a case is overdue, or after a report of a safety risk, fraud or a scam, a staff member may join the booking chat as "Familiarise Support". Everyone in the chat sees a banner and a message when this happens. We never join silently. Support leaves automatically when the case is resolved.',
          "You don't have to reply in the chat. If we ask you for evidence and you don't respond by the deadline, we decide on the evidence we have.",
        ],
      },
      {
        heading: "How you're told",
        paragraphs: [
          "After a decision, we tell the people in the case that our team reviewed messages related to it. We may delay or skip this notice when telling you would put someone at risk, help a fraud continue, or break the law.",
        ],
      },
      {
        heading: "If you disagree",
        paragraphs: [
          'You can appeal a decision once, within 7 days, from your request page. You can also contact our Grievance Officer through the Grievance Redressal page (/grievance). "Report a problem and how decisions work" explains the full process.',
        ],
      },
    ],
  },
  {
    slug: "report-a-problem",
    category: "help",
    title: "Report a problem and how decisions work",
    excerpt:
      "Continue an existing request, reopen one that didn't work, answer evidence requests, and appeal a decision.",
    updated: "October 2026",
    contactCategory: "general",
    related: ["help/how-we-review-messages", "help/tickets-and-contact"],
    sections: [
      {
        heading: "Report a problem",
        paragraphs: [
          "Open the booking and choose Get help. Pick what went wrong and follow the steps. If we can't fix it straight away, this creates a request with a reference number, which you can follow on your request page. For problems not tied to a booking, use the support page in your dashboard.",
        ],
      },
      {
        heading: "Already have a request? Continue it",
        paragraphs: [
          "Use New request only for a different, unrelated problem. Duplicate requests slow things down.",
        ],
        list: [
          "Continue: if you already have an open request about the same booking, add to it.",
          "This didn't fix it: within 14 days of a request being resolved, reopen the same request.",
          "Appeal: after a decision, appeal it once. A new request does not undo a decision.",
          "New request: only for a different problem.",
        ],
      },
      {
        heading: "Evidence requests",
        paragraphs: [
          "We may ask you, the other party or both for evidence, such as screenshots, documents or an explanation. Each request shows a deadline on your request page, usually 48 hours. If a party doesn't respond by the deadline, we decide on the evidence we have.",
        ],
        list: [
          "File types: PDF, JPEG, PNG, WebP, TXT and DOCX.",
          "Up to 20 MB per file.",
          "Up to 20 files per person per case.",
          "Never send OTPs, UPI PINs, card numbers or passwords.",
        ],
      },
      {
        heading: "How decisions work",
        paragraphs: [
          'A member of our support team reviews your request, the booking\'s records (such as join and leave times and payments) and any evidence. Where needed, they may read the booking chat, as explained in "How and why we review messages". We then record a decision and explain it to both sides.',
          "If the decision includes a refund, credit or make-up session, we carry it out through Familiarise under the Cancellation & Refund Policy. You don't need to arrange anything with the other party.",
        ],
      },
      {
        heading: "Appeals",
        paragraphs: [
          "You can appeal once, within 7 days of the decision, from your request page. Tell us what you think we got wrong and add anything new. If you're still unhappy after the appeal, you can contact our Grievance Officer through the Grievance Redressal page (/grievance). This doesn't affect your other legal rights.",
        ],
      },
      {
        heading: "Service complaints vs chargebacks",
        paragraphs: [
          "Reporting a problem with a booking is a service complaint. A payment dispute (chargeback) is when you ask your bank to reverse a charge. Report a problem first: it's usually faster, and a chargeback freezes the amount, pauses a plan or a class seat, and pauses changes to a one-to-one booking.",
        ],
      },
    ],
  },
  {
    slug: "tickets-and-contact",
    category: "help",
    title: "How do I contact support and track my support case?",
    excerpt:
      "Per-booking help vs general support cases, reference numbers, response times, and platform status.",
    updated: "October 2026",
    contactCategory: "general",
    related: ["help/report-a-problem", "help/privacy-cookies-safety"],
    sections: [
      {
        heading: "Pick the right channel",
        paragraphs: [
          "For a specific booking, use Get help on that appointment to report a problem — it opens a request with full booking context attached. For everything else, use Contact us (general, technical, billing, booking, expert, enterprise, feedback) or the in-dashboard support page. Enterprise and team-training inquiries route to the sales pipeline instead of the support queue.",
        ],
      },
      {
        heading: "References, response times, and status",
        paragraphs: [
          "Requests carry a reference number and target acknowledgement within 24 hours. Resolution follows the applicable category deadline; urgent content complaints have shorter deadlines. Waiting for a reply does not extend a statutory deadline. During incidents a banner describes the degradation; a full maintenance page auto-refreshes every 30 seconds — check it before opening a duplicate request.",
        ],
        list: [
          "Continue your open request instead of opening a new one.",
          "Attach screenshots, payment IDs, and timestamps up front.",
          "One problem per request resolves faster than bundled complaints.",
        ],
      },
    ],
  },
  {
    slug: "browser-support",
    category: "help",
    title: "Which browsers and devices work? Is there a mobile app?",
    excerpt:
      "Browser-only access today, responsive design, and why iOS push is unavailable.",
    updated: "September 2026",
    contactCategory: "technical",
    related: ["video/how-to-join", "help/notification-preferences"],
    sections: [
      {
        heading: "Browser support, no app yet",
        paragraphs: [
          "Familiarise runs in the browser — there is no mobile app or offline mode yet. Use a current Chrome, Edge, Firefox, or Safari on desktop or mobile; everything, including video sessions and checkout, is responsive. Because there is no installed app, iPhone push notifications are unavailable until native push launches.",
        ],
      },
      {
        heading: "If something looks broken",
        paragraphs: [
          "Update the browser, disable aggressive ad-blockers for the session domain, and allow camera and microphone for meetings. Going offline pauses live features rather than caching them — reconnect to resume.",
        ],
      },
    ],
  },
];
