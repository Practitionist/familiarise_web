# Familiarise Platform Testing Playbook

**Welcome!** This document is your complete guide to understanding every feature of the Familiarise platform. Read it end-to-end in your first week, then use it as a reference.

**Last updated:** March 2026

---

## Table of Contents

- [Part 1: Platform Overview](#part-1-platform-overview)
- [Part 2: Getting Started](#part-2-getting-started)
- [Part 3: Feature Walkthrough](#part-3-feature-by-feature-walkthrough)
- [Part 4: Key Workflows](#part-4-key-workflows-visual-guides)
- [Part 5: Testing Checklists](#part-5-testing-checklists)
- [Part 6: Data Models](#part-6-key-data-models-simplified)
- [Part 7: Glossary](#part-7-glossary)

---

# Part 1: Platform Overview

## What Is Familiarise?

Familiarise is an **expert consultation marketplace** — think of it as "Shopify for Knowledge Businesses." It connects professionals (consultants) who have expertise with people (consultees) who need that expertise, through live video sessions, recurring mentorship, group webinars, and multi-week courses.

Unlike competitors that just provide a booking link + Zoom, Familiarise has **built-in HD video calls, real-time chat, session recording, document review, automatic scheduling, and Indian payment processing (UPI via Razorpay)** — all in one platform.

The platform supports **4 user roles** and **4 service types**, handles payments through **4 gateways**, and runs **25+ automated maintenance jobs** to keep everything running smoothly.

## Architecture Overview

```mermaid
graph TB
    subgraph "Frontend"
        A[Next.js 15 + React 18] --> B[TailwindCSS + Radix UI]
    end

    subgraph "Backend & Database"
        A --> C[Prisma 7.3 ORM]
        C --> D[(PostgreSQL via Supabase)]
        A --> E[Upstash Redis - Caching & Rate Limiting]
    end

    subgraph "Authentication"
        A --> F[BetterAuth - Email/Password + OAuth]
    end

    subgraph "Video & Chat"
        A --> G[Stream.io Video SDK]
        A --> H[Stream.io Chat SDK]
    end

    subgraph "Payments"
        A --> I[Razorpay - India UPI/Cards]
        A --> J[Stripe - International]
    end

    subgraph "Communications"
        A --> M[Novu - In-App Notifications]
        A --> N[Resend - Transactional Email]
    end

    subgraph "Storage"
        D --> O[Supabase Storage - Files and Previews]
        G --> P[Stream Storage - 14 days]
        P -->|transfer-recordings| R2N[Cloudflare R2 - Recordings]
    end

    subgraph "Hosting"
        Q[Netlify - Primary] --> A
    end
```

## The 4 User Roles

```mermaid
graph TB
    subgraph "Role Hierarchy"
        ADMIN["ADMIN<br/>Full platform control<br/>Configuration, maintenance,<br/>tax management"]
        STAFF["STAFF<br/>Day-to-day operations<br/>Payments, moderation,<br/>support, payouts"]
        CONSULTANT["CONSULTANT<br/>Service provider<br/>Creates services, manages<br/>appointments, earns money"]
        LEARNER["LEARNER<br/>Service consumer<br/>Books sessions, attends<br/>calls, leaves reviews"]
    end

    ADMIN --> STAFF
    STAFF --> CONSULTANT
    STAFF --> LEARNER
```

| Role           | Who They Are                       | What They Can Do                                                                 |
| -------------- | ---------------------------------- | -------------------------------------------------------------------------------- |
| **Consultee**  | A client/learner seeking expertise | Browse experts, book sessions, join video calls, leave reviews, manage referrals |
| **Consultant** | A professional offering expertise  | Create services, set availability, conduct sessions, earn money, manage payouts  |
| **Staff**      | Operations team member             | Manage payments, refunds, disputes, moderation, support tickets                  |
| **Admin**      | Platform owner/super admin         | Everything staff can do + configuration, maintenance mode, tax, system jobs      |

## The 4 Service Types

```mermaid
graph LR
    subgraph "Service Types"
        C["1:1 Consultation<br/>Single session<br/>One consultant + one consultee<br/>30-120 minutes"]
        S["Subscription<br/>Recurring monthly<br/>N calls per week<br/>MRR for consultants"]
        W["Webinar<br/>One-to-many broadcast<br/>Up to 100+ participants<br/>Single event"]
        CL["Class<br/>Multi-week cohort<br/>Structured curriculum<br/>4-16 week programs"]
    end
```

| Feature              | Consultation               | Subscription          | Webinar                    | Class                     |
| -------------------- | -------------------------- | --------------------- | -------------------------- | ------------------------- |
| **Format**           | 1-on-1                     | 1-on-1 recurring      | 1-to-many                  | Group, multi-session      |
| **Duration**         | Single session             | Monthly (1-12 months) | Single event               | 4-16 weeks                |
| **Participants**     | 2 (consultant + consultee) | 2                     | Up to 100+                 | Up to N (configurable)    |
| **Pricing**          | Per session                | Monthly subscription  | Per attendee               | Per enrollment            |
| **Trial**            | No                         | Yes (30 or 60 min)    | No                         | No                        |
| **Collaborators**    | No                         | No                    | Yes (co-hosts, moderators) | Yes (co-instructors, TAs) |
| **Recording**        | Optional                   | Optional              | Optional                   | Optional                  |
| **Materials**        | Yes                        | Yes + curriculum      | Yes                        | Yes + curriculum          |
| **Request Approval** | Yes                        | Yes                   | No (direct checkout)       | No (direct checkout)      |

---

# Part 2: Getting Started

## Setting Up Your Development Environment

### Prerequisites

- Node.js 18+
- npm or pnpm
- Git
- A code editor (VS Code recommended)

### Steps

1. **Clone the repository:**

   ```bash
   git clone <repo-url>
   cd familiarise_web
   ```

2. **Install dependencies:**

   ```bash
   npm install
   ```

3. **Set up environment variables:**
   - Copy `.env.sample` to `.env`
   - Ask the team lead for the actual values
   - Key variables you need to know about (don't worry about the values yet):

   | Variable                              | What It Does                             |
   | ------------------------------------- | ---------------------------------------- |
   | `DATABASE_URL`                        | Connects to Supabase PostgreSQL database |
   | `NEXT_PUBLIC_STREAM_API_KEY`          | Stream.io video/chat (public key)        |
   | `STREAM_API_SECRET`                   | Stream.io server-side key                |
   | `RAZORPAY_KEY_ID` / `RAZORPAY_SECRET` | Razorpay payment gateway                 |
   | `STRIPE_SECRET_KEY`                   | Stripe payment gateway                   |
   | `RESEND_API_KEY`                      | Email sending                            |
   | `NOVU_API_KEY`                        | In-app notifications                     |
   | `UPSTASH_REDIS_*`                     | Redis for caching and rate limiting      |
   | `BETTER_AUTH_SECRET`                  | Authentication encryption key            |

4. **Run the development server:**

   ```bash
   npm run dev
   ```

5. **Open the app:** Go to `http://localhost:3000`

### Creating Test Accounts

You'll need accounts for each role to test features:

1. **Consultee account:** Sign up normally at `/auth/signup` and select "I'm looking for expert help"
2. **Consultant account:** Sign up at `/auth/signup` and select "I'm an expert" — you'll go through the onboarding flow
3. **Staff account:** Ask the team lead to create one for you, or update the `role` field in the database
4. **Admin account:** Same as staff — must be manually set in the database

**Tip:** Use different email addresses for each role. A pattern like `yourname+consultee@gmail.com`, `yourname+consultant@gmail.com` etc. works great (Gmail ignores the `+` part).

---

# Part 3: Feature-by-Feature Walkthrough

## 3.1 Authentication & Onboarding

### Sign Up

**What:** Creates a new user account. Users choose their role during sign-up.

**Where:** `/auth/signup`

**Who:** Anyone (public)

**How to test:**

1. Go to `/auth/signup`
2. Enter email, password, and name
3. Click "Sign Up"
4. On `/auth/verify-email`, type the 6-digit code from the email (there is no link to click)
5. You are signed in and sent to `/form/onboarding`, where you choose Consultee, Consultant or Organization
6. An invited user, or one who joined through SSO, goes to `/onboarding/gate` (date of birth, 18+, and consent) instead of the wizard

**What to look for:** Successful account creation, the code accepted, correct role assignment after onboarding, proper redirect.

**Also supports:** Google and GitHub OAuth login via BetterAuth.

### Sign In

**Where:** `/auth/signin`

**How to test:**

1. Go to `/auth/signin`
2. Enter your credentials
3. You should be redirected to your role's dashboard

### Password Reset

**Where:** `/auth/forgot-password` → email with reset link → `/auth/reset-password`

**How to test:**

1. Go to `/auth/forgot-password`
2. Enter your email
3. Check email for reset link
4. Click the link, enter new password
5. Try logging in with the new password

### Consultant Onboarding

**What:** Multi-step form that new consultants must complete before they can list services.

**Where:** `/form/onboarding`

**Who:** New consultants only

```mermaid
graph TD
    A[Sign Up as Consultant] --> B[Step 1: Basic Info<br/>Name, phone, timezone]
    B --> C[Step 2: Professional Background<br/>Headline, bio, experience years]
    C --> D[Step 3: Expertise<br/>Domain, subdomain, tags]
    D --> E[Step 4: Work Experience<br/>Past roles, companies]
    E --> F[Step 5: Education<br/>Degrees, institutions]
    F --> G[Step 6: Certifications<br/>Professional certs]
    G --> H[Step 7: Availability Setup<br/>Weekly slots or custom]
    H --> I[Step 8: Create First Service<br/>Consultation, subscription, etc.]
    I --> J[Step 9: Payout Setup<br/>Bank account, UPI, Stripe]
    J --> K[Step 10: Tax Info<br/>PAN, GSTIN for India]
    K --> L[Profile Complete!<br/>Redirect to Dashboard]
```

**How to test:**

1. Sign up as a consultant
2. Walk through each step — try both filling everything and skipping optional fields
3. After completion, check that:
   - Your profile appears at `/explore/experts`
   - Your dashboard loads at `/dashboard/consultant/[id]/home`
   - Your availability shows correctly

---

## 3.2 Consultant Features

### Profile Management

**What:** Consultants manage their public-facing profile that consultees see.

**Where:** `/dashboard/consultant/[id]/settings`

**Who:** Consultant

**How to test:**

1. Go to Settings in your consultant dashboard
2. Update your bio, headline, expertise areas
3. Upload a profile image
4. Add social links (LinkedIn, GitHub, Twitter, website)
5. Visit your public profile at `/explore/experts/[consultantId]` to see the changes
6. Check that your verification status badge shows correctly

**What to look for:** Changes reflect on public profile, image uploads work, social links are clickable.

### Service Creation (Planner)

**What:** Consultants create the services they want to offer. This is the core feature.

**Where:** `/dashboard/consultant/[id]/sell/sessions` and `sell/programs`

**Who:** Consultant

```mermaid
graph TD
    A[Go to Planner] --> B{Choose Service Type}
    B -->|1:1| C[Create Consultation Plan<br/>Title, description, price,<br/>duration, topics]
    B -->|Recurring| D[Create Subscription Plan<br/>Monthly price, calls/week,<br/>session duration, trial option]
    B -->|Group Live| E[Create Webinar<br/>Title, date, max participants,<br/>price, collaborators]
    B -->|Multi-week| F[Create Class<br/>Duration in months, meetings/week,<br/>curriculum, collaborators]

    C --> G[Plan Created!<br/>Now set availability slots]
    D --> G
    E --> G
    F --> G
```

**How to test each service type:**

**Consultation:**

1. Go to Planner → Create Consultation
2. Fill in: title, description, price (e.g., 999 = ₹999), duration (1 hour)
3. Add topics and learning outcomes
4. Upload materials (optional PDF/docs)
5. Save and verify it appears in your planner list

**Subscription:**

1. Go to Planner → Create Subscription
2. Fill in: title, monthly price, calls per week, session duration
3. Enable a trial (30 min or 60 min) — this lets consultees try the service first (free or paid, per the plan's trial price)
4. Set plan duration (1 month, 3 months, etc.)
5. Add subscription content/curriculum
6. Save

**Webinar:**

1. Go to Planner → Create Webinar
2. Fill in: title, description, price per attendee, max participants
3. Set the date and time
4. Enable recording (optional)
5. Add collaborators (optional — co-hosts, moderators)
6. Save

**Class:**

1. Go to Planner → Create Class
2. Fill in: title, duration (months), meetings per week, price
3. Set max participants
4. Add class content/curriculum (ordered lessons)
5. Add collaborators (optional — co-instructors, TAs)
6. Save

### Availability & Scheduling

**What:** Consultants set when they're available for bookings. Two modes: weekly recurring slots and custom one-off slots.

**Where:** `/dashboard/consultant/[id]/availability`

**Who:** Consultant

**How to test:**

1. Go to Planner → Schedule
2. **Weekly mode:** Set recurring slots (e.g., Monday 10:00-11:00 AM, Wednesday 2:00-3:00 PM)
3. **Custom mode:** Set specific date/time ranges for one-off availability
4. Check timezone handling: slots are stored in UTC but displayed in your local timezone
5. Try creating an overnight slot (e.g., 11:00 PM - 1:00 AM next day) — this tests UTC handling

**What to look for:**

- Overlap detection (can't create conflicting slots)
- Slots appear correctly on your public profile for consultees to book
- Timezone conversion is accurate

### Appointment Management

**What:** View and manage all your sessions — past, present, and upcoming.

**Where:** `/dashboard/consultant/[id]/appointments`

**Who:** Consultant

**How to test:**

1. Navigate to Appointments
2. You'll see tabs for each service type: Consultations, Subscriptions, Webinars, Classes
3. Click on any appointment to see details:
   - Participant info
   - Session status
   - Documents uploaded
   - Recording link (if available)
   - Chat access
4. Try joining a video call from here

### Requests & Approvals

**What:** When a consultee wants to book a consultation or subscription, they can send a request. The consultant reviews and approves/rejects it. Only after approval does the consultee pay.

**Where:** `/dashboard/consultant/[id]/requests`

**Who:** Consultant

```mermaid
sequenceDiagram
    participant Consultee
    participant Platform
    participant Consultant

    Consultee->>Platform: Request consultation
    Platform->>Consultant: Notification: New request!
    Consultant->>Platform: Review request + notes
    alt Approved
        Consultant->>Platform: Approve request
        Platform->>Consultee: "Approved! Please pay to confirm"
        Consultee->>Platform: Makes payment
        Platform->>Consultant: "Payment received, session confirmed"
        Platform->>Platform: Create appointment & slots
    else Rejected
        Consultant->>Platform: Reject request (with reason)
        Platform->>Consultee: "Request declined: [reason]"
    end
```

**How to test:**

1. From a consultee account, request a consultation with your consultant account
2. Switch to consultant account → go to Requests
3. You should see the pending request
4. Try approving it and see the status change to "Approved - Pending Payment"
5. Switch to consultee account, make the payment
6. Verify the appointment is created

### Earnings & Revenue

**What:** Track all money earned from sessions, with breakdowns by service type and status.

**Where:** `/dashboard/consultant/[id]/earnings`

**Who:** Consultant

**How to test:**

1. After completing a paid session, check the Earnings page
2. You should see the breakdown:
   - Gross amount (what the consultee paid)
   - Platform commission (10-20%)
   - Your net earnings
   - Status: PENDING → HELD → READY → PAID

**What to look for:** Earnings status transitions, commission calculation accuracy, multi-currency display if applicable.

### Payout Setup

**What:** Configure how you receive your money — bank transfer, UPI, or Stripe Connect.

**Where:** `/dashboard/consultant/[id]/settings` → Payout section

**Who:** Consultant

**How to test:**

1. Go to Settings → Payout
2. Add a bank account (account number, IFSC) OR UPI ID OR Stripe Connect
3. Set one as default
4. Check that it appears in payout requests

### Tax Information

**What:** Indian consultants must provide PAN for TDS (Tax Deducted at Source) compliance. The platform deducts 10% TDS (or 20% without PAN) under Section 194J.

**Where:** `/dashboard/consultant/[id]/settings` → Tax section

**Who:** Consultant (India only)

**How to test:**

1. Go to Settings → Tax Information
2. Enter PAN number (encrypted with AES-256-GCM before storage)
3. Optionally enter GSTIN
4. Check that TDS deductions appear correctly on payout records

### Recordings

**What:** Session recordings are automatically saved when enabled. Stream holds the file for 14 days; the `transfer-recordings` job (every 6 hours) copies it to Cloudflare R2, where it stays until the platform retention window ends.

**Where:** `/dashboard/consultant/[id]/recordings`

**Who:** Consultant

**How to test:**

1. Enable recording on a service plan
2. Conduct a session
3. After the session, check Recordings page
4. The host starts and stops recording manually. You should see the recording with status: PROCESSING → READY (playable from Stream) → TRANSFERRING → AVAILABLE (after the next transfer run)

### Chat

**What:** Real-time messaging with consultees using Stream.io Chat SDK.

**Where:** `/dashboard/consultant/[id]/chats`

**Who:** Consultant

**How to test:**

1. Go to Chats
2. Select a conversation with a consultee
3. Send a text message
4. Confirm the composer has no attachment/paperclip button, and a dropped or pasted file is rejected
5. Open a chat tied to an appointment and confirm the composer shows "Share files under Documents for this session", linking to that appointment's Documents tab
6. Check that messages appear in real-time on both sides

### Collaborations

**What:** Invite other consultants to co-host webinars or co-instruct classes, with revenue sharing.

**Where:** `/dashboard/consultant/[id]/collaborations`

**Who:** Consultant

```mermaid
graph TD
    A[Consultant A creates Webinar] --> B[Invites Consultant B as Co-Host]
    B --> C[Consultant B receives invitation]
    C -->|Accept| D[Collaborator Active]
    C -->|Decline| E[Invitation Declined]
    D --> F[Revenue Split Configured<br/>e.g., 70% Owner / 30% Co-Host]
    F --> G[Each seat paid for while they are<br/>on the team is split at capture]
```

**How to test:**

1. Create a webinar or class
2. Open the saved plan in the offering editor → Collaborators tab → Invite
3. Search for another consultant, assign a role (Co-Host, Moderator, Guest Speaker, etc.)
4. Set the revenue share (a whole percent from 1 to 90) and review the invitation
5. Switch to the other consultant's account — they should see the invitation
6. Accept the invitation (the accept confirms the role and share shown)
7. After a seat is paid for, check that its earnings are split between the owner and the collaborator; a seat paid for after the collaborator is removed must not include them

**Collaborator roles:**

- Webinar: CO_HOST, MODERATOR, GUEST_SPEAKER, TECHNICAL_SUPPORT
- Class: CO_INSTRUCTOR, TEACHING_ASSISTANT, GUEST_LECTURER, CONTENT_CREATOR

### Referral Codes

**What:** Consultants can generate referral codes to share. When someone signs up using the code, both parties earn credits.

**Where:** `/dashboard/consultant/[id]/referrals`

**Who:** Consultant

**How to test:**

1. Go to Referrals
2. Copy your auto-generated referral code
3. Optionally, customize the code
4. Share the link: `/r/[code]`
5. Have someone sign up using that link
6. Check that referral credits appear for both parties

### Trial Sessions

**What:** Trial sessions for subscription plans (free or paid via trialPricePaise). A consultant-consultee pair holds at most one live or delivered trial; after a cancelled one the learner may request again, and both trials stay listed.

**Where:** `/dashboard/consultant/[id]/trials`

**Who:** Consultant

**How to test:**

1. Enable a trial on a subscription plan (30 or 60 minutes)
2. From a consultee account, request a trial
3. From consultant account, go to Trials → approve the trial
4. Conduct the trial session
5. Check conversion tracking: did the consultee subscribe after the trial?

---

## 3.3 Consultee Features

### Browsing & Searching Experts

**What:** The marketplace where consultees discover and explore consultant profiles.

**Where:** `/explore/experts`

**Who:** Anyone (public, no login required)

**How to test:**

1. Go to `/explore/experts`
2. Browse the expert directory
3. Use filters: domain (tech, business, etc.), subdomain, tags
4. Sort by rating, experience, or price
5. Click on a consultant card to view their full profile

### Viewing Consultant Profiles

**Where:** `/explore/experts/[consultantId]`

**Who:** Anyone (public)

**How to test:**

1. Click on any consultant from the directory
2. Check that you see:
   - Bio, headline, experience
   - Ratings and reviews
   - Services offered (with prices)
   - Available time slots
   - Languages, expertise
   - Verification badge (if verified)
   - Social links

### Booking a Consultation (Full Checkout Flow)

**What:** The end-to-end process of booking a paid 1:1 session.

```mermaid
graph TD
    A[Browse Experts] --> B[Select Consultant]
    B --> C[Choose Service Plan]
    C --> D[Select Available Time Slot]
    D --> E[Add Notes/Message]
    E --> F{Request or Direct Checkout?}
    F -->|Request| G[Send Request to Consultant]
    G --> H[Consultant Approves]
    H --> I[Consultee Pays]
    F -->|Direct| I
    I --> J{Apply Discount?}
    J -->|Yes| K[Enter Discount Code or Referral Credit]
    J -->|No| L[Proceed to Payment]
    K --> L
    L --> M{Choose Payment Gateway}
    M -->|UPI/Cards India| N[Razorpay Checkout]
    M -->|International| O[Stripe Checkout]
    N --> P[Payment Webhook Received]
    O --> P
    P --> Q[Appointment Created]
    Q --> R[Confirmation Email Sent]
    R --> S[Appear in Both Dashboards]
```

**How to test:**

1. Log in as consultee
2. Go to `/explore/experts` → select a consultant
3. Click on a consultation plan
4. Select an available time slot
5. Add a note (optional)
6. Submit the request (or proceed to checkout directly)
7. If request workflow: switch to consultant account, approve request, switch back
8. Complete payment (Razorpay for India, Stripe for international)
9. Check:
   - Payment appears in consultee's payment history
   - Appointment appears in both consultant and consultee dashboards
   - Confirmation email received
   - Earnings record created for consultant

### Joining Video Sessions

**What:** Join a live video call for any booked session.

**Where:** Accessible from appointment detail page, or via the meeting link

**Who:** Consultee (and Consultant)

**How to test:**

1. Find your upcoming appointment in the dashboard
2. Click "Join Session" when it's time
3. You'll enter the Stream.io video call interface
4. Test:
   - Video and audio work
   - Screen sharing works
   - In-call chat works
   - Recording indicator shows (if enabled)

### Leaving Reviews

**What:** After a session, consultees can rate and review the consultant.

**Where:** Post-session prompt, or from appointment history

**Who:** Consultee

**How to test:**

1. After completing a session, you should see a review prompt
2. Rate 1-5 stars
3. Write a review comment
4. Submit
5. Check that the review appears on the consultant's public profile

### Payment History & Invoices

**Where:** `/dashboard/consultee/[id]/payments`

**How to test:**

1. After making a payment, go to Payments
2. You should see all transactions with: amount, date, status, gateway
3. Download an invoice (PDF format with GST details if applicable)

### Referral Credits

**Where:** `/dashboard/consultee/[id]/referrals`

**How to test:**

1. Use someone's referral code during signup (via `/r/[code]`)
2. Both you and the referrer should receive credits
3. Check your available credit balance
4. Try using credits as a discount during checkout

### Resources & Materials

**Where:** `/dashboard/consultee/[id]/library?tab=documents`

**How to test:**

1. Book a session with a consultant who has uploaded materials
2. After booking, open Library › Documents (the plan materials table)
3. You should see downloadable files (PDFs, documents, etc.)
4. Try downloading a resource

---

## 3.4 Video & Chat (Stream.io)

### How Video Calls Work

```mermaid
graph LR
    subgraph "Before Session"
        A[Appointment Created] --> B[Stream.io Call Created]
        B --> C[Both users get call token]
    end

    subgraph "During Session"
        D[User clicks Join] --> E[Stream.io Video SDK connects]
        E --> F[HD Video + Audio]
        E --> G[Screen Sharing]
        E --> H[In-Call Chat]
        E --> I[Recording if enabled]
    end

    subgraph "After Session"
        I --> J[Recording on Stream S3<br/>Available for 2 weeks]
        J --> K[Auto-transfer to Supabase<br/>Permanent storage]
    end
```

### Video Call Features

| Feature                  | Description                                   | How to Test                                                         |
| ------------------------ | --------------------------------------------- | ------------------------------------------------------------------- |
| **HD Video**             | Multi-participant video calling               | Join a session, check video quality                                 |
| **Audio**                | Full-duplex audio                             | Speak during a call, check for echo/delay                           |
| **Screen Sharing**       | Share your screen or a specific window        | Click screen share icon during a call                               |
| **Recording**            | Auto-records session (if enabled on the plan) | Start a session with recording enabled, check recordings page after |
| **In-Call Chat**         | Text chat during video sessions               | Send messages while in a call                                       |
| **Participant Controls** | Mute/unmute, camera on/off                    | Toggle your mic and camera during a call                            |

### Chat Messaging

**What:** Persistent text messaging between consultants and consultees, powered by Stream.io Chat.

**Where:** `/dashboard/consultant/[id]/chats` or `/dashboard/consultee/[id]/messages`

**Features:**

- 1:1 direct messaging
- Group channels for webinars/classes
- Text-only chat — no composer attachment selector; dropped, pasted, and API uploads are rejected
- Message history (searchable)
- Typing indicators
- Read receipts
- Real-time sync

**How to test:**

1. As a consultee, book a session with a consultant
2. Go to Messages/Chats
3. Find the conversation channel
4. Send a text message — it should appear instantly on both sides
5. Confirm the composer has no attachment/paperclip button, and a dropped or pasted file is rejected
6. Open the appointment-linked chat and confirm the Documents hint links to that appointment's Documents tab
7. Search for a past message

---

## 3.5 Payment System

### Checkout Flow

```mermaid
graph TD
    A[Consultee selects plan & slot] --> B[Checkout page loads]
    B --> C{Discount code?}
    C -->|Yes| D[Validate code<br/>Apply % or flat discount]
    C -->|No| E[Show full price]
    D --> E
    E --> F{Referral credits?}
    F -->|Yes| G[Apply credit balance<br/>Reduce amount]
    F -->|No| H[Final amount calculated]
    G --> H
    H --> I{Tax calculation}
    I --> J[GST 18% if applicable]
    J --> K{Gateway selection}
    K -->|India| L[Razorpay<br/>UPI, Cards, Netbanking]
    K -->|International| M[Stripe<br/>Cards, ACH, SEPA]
    L --> N[Payment processed]
    M --> N
    N --> O[Webhook received by platform]
    O --> P{Payment successful?}
    P -->|Yes| Q[Create appointment<br/>Allocate slots<br/>Create earnings record<br/>Send confirmation email]
    P -->|No| R[Show error page<br/>No booking created]
```

### Payment Gateways

| Gateway      | Region        | Payment Methods                              | When Used                       |
| ------------ | ------------- | -------------------------------------------- | ------------------------------- |
| **Razorpay** | India         | UPI, debit/credit cards, netbanking, wallets | Indian consultees paying in INR |
| **Stripe**   | International | Credit/debit cards, ACH, SEPA                | Non-Indian consultees           |

### Payment States

```mermaid
stateDiagram-v2
    [*] --> PENDING: Checkout initiated
    PENDING --> SUCCEEDED: Payment confirmed via webhook
    PENDING --> FAILED: Payment declined or error
    PENDING --> EXPIRED: Session timeout (30 min)
    FAILED --> [*]
    EXPIRED --> [*]
    SUCCEEDED --> [*]
```

### Refund Process

**What:** When a session is cancelled or disputed, consultees can receive refunds.

**Where:** Staff/Admin dashboard → Refunds

```mermaid
graph TD
    A[Refund Requested] --> B[Staff Reviews]
    B --> C{Approve?}
    C -->|Yes| D[Initiate refund via gateway]
    D --> E[Gateway processes refund]
    E --> F{Successful?}
    F -->|Yes| G[Refund SUCCEEDED<br/>Earnings reversed<br/>Consultee notified]
    F -->|No| H[Refund FAILED<br/>Retry or manual handling]
    C -->|No| I[Refund CANCELLED<br/>Reason documented]
```

**How to test:**

1. Create a paid booking
2. From staff dashboard → Refunds → initiate a refund
3. Check that:
   - Refund status updates (PENDING → SUCCEEDED)
   - Consultee's payment record shows the refund
   - Consultant's earnings are adjusted (REFUNDED status)

### Dispute Handling

**What:** When a payment is disputed (chargeback), the platform must respond with evidence.

**Where:** Staff/Admin dashboard → Disputes

**Dispute states:**

- `WARNING_NEEDS_RESPONSE` → `WARNING_UNDER_REVIEW` → `WARNING_CLOSED`
- `NEEDS_RESPONSE` → `UNDER_REVIEW` → `WON` or `LOST` or `CHARGE_REFUNDED`

**How to test:**

1. From staff dashboard, view any disputes
2. Check the evidence submission flow
3. Track the dispute lifecycle through its states

### Discount Codes

**What:** Promo codes that give percentage or fixed amount discounts.

**Where:** Created by admin; applied at checkout

**Types:**

- `PERCENTAGE` — e.g., 20% off
- `FIXED_AMOUNT` — e.g., ₹200 off

**How to test:**

1. Create a discount code (via admin/API)
2. At checkout, enter the code
3. Verify the price reduction
4. Check that usage count increments
5. Check that expired codes are rejected

---

## 3.6 Payout System

### Earnings Lifecycle

```mermaid
stateDiagram-v2
    [*] --> PENDING: Payment received
    PENDING --> HELD: Hold period starts<br/>(dispute protection window)
    HELD --> READY: Hold period ends<br/>(released for payout)
    READY --> PAID: Payout processed<br/>(money sent to bank)
    PENDING --> REFUNDED: Refund issued
    HELD --> REFUNDED: Refund issued
    READY --> REFUNDED: Refund issued
```

**Earnings breakdown for a ₹1,000 session:**

| Line Item                                 | Amount   |
| ----------------------------------------- | -------- |
| Consultee pays                            | ₹1,000   |
| Platform commission (10-20%)              | ₹100-200 |
| Consultant gross earnings                 | ₹800-900 |
| TDS deduction (10% with PAN, 20% without) | ₹80-180  |
| Net payout to consultant                  | ₹720-820 |

### Payout Process

```mermaid
graph TD
    A[Earnings reach READY status] --> B[Create Payout Batch<br/>Monthly or manual]
    B --> C[Staff/Admin Approves Batch]
    C --> D[Process Payout]
    D --> E{Method}
    E -->|Bank Transfer| F[Razorpay Payout API]
    E -->|UPI| G[Razorpay UPI Payout]
    E -->|Stripe| H[Stripe Transfer]
    F --> I{Successful?}
    G --> I
    H --> I
    I -->|Yes| J[Status: COMPLETED<br/>Consultant notified]
    I -->|No| K[Status: FAILED<br/>Retry or manual]
```

**How to test:**

1. Complete a paid session as a consultant
2. Wait for earnings to appear (PENDING)
3. From staff dashboard → Payouts:
   - Create a payout batch
   - Approve the batch
   - Process the payout
4. Check payout status transitions

---

## 3.7 Staff Dashboard

The staff dashboard is the operations control center. Here's everything staff can do:

### Payment Management

**Where:** `/dashboard/staff/[id]/payments`

- View all payments across the platform
- Filter by status (PENDING, SUCCEEDED, FAILED, EXPIRED)
- Filter by gateway (Razorpay, Stripe)
- View payment details and associated bookings

### Refund Management

**Where:** `/dashboard/staff/money/refunds` (read) and the refund panel of a support case (act)

- Track refund status and history on the Refunds list; STAFF read it, and an ADMIN issues refunds from it
- Send a support refund from a case within the staff limits: ₹5,000 per payment and ₹30,000 over a rolling 24 hours (`lib/support/staff-refund-limits.ts`). The review dialog shows what is left; above either limit it says an admin sends the refund and keeps its confirm button off

### Dispute Resolution

**Where:** `/dashboard/staff/[id]/disputes`

- Monitor active disputes
- Submit evidence to payment gateways (ADMIN; STAFF read the dispute)
- Track dispute outcomes (WON/LOST)
- Manage deadline alerts (45-day window)

### Payout Management

**Where:** `/dashboard/staff/money/payouts`

- View payouts by status and track each one; STAFF read the list only, with no Approve, Reject or tabs
- An ADMIN approves or rejects a waiting payout, one they created included, and works the Earnings and Organisations tabs; a payout at ₹10,000 or more asks them to type APPROVE

### Moderation

**Where:** `/dashboard/staff/[id]/moderation`

```mermaid
graph TD
    A[User Reports Content] --> B[Report Created<br/>Status: PENDING]
    B --> C[Staff Reviews Report]
    C --> D{Action?}
    D -->|No violation| E[DISMISSED]
    D -->|Violation found| F{Severity?}
    F -->|Minor| G[WARNING_ISSUED]
    F -->|Content issue| H[CONTENT_REMOVED]
    F -->|Serious| I[USER_SUSPENDED]
    F -->|Extreme| J[USER_BANNED]
```

**Sub-features:**

- **Profile Verification** (its own page, `users.verify`): review consultant profiles and approve, reject or ask for more, with a reason for the audit log that the applicant does not see.
- **Report Management:** the Reports tab lists pending reports, oldest first; a row opens the report's own page. A decision is one choice and one reason, required for everything except Dismiss, and each writes an audit row. Suspend, Ban, Lift ban and removing a public review are ADMIN only; the suspension length is asked only after Suspend is picked. "Decide and next" opens the next open report.
- **Review Moderation:** a reported review is a report of type Review. Its page shows the review, whether it was removed and by whom, and earlier actions on it; an admin removes it with a reason. An anonymous review shows its author to staff, labelled "Anonymous to the public".
- **Tab counts:** Reports and Products each show their open count, and the two add up to the sidebar badge.
- Reports page 20 at a time with "1–20 of N".

### Products

**Where:** `/dashboard/<tree>/moderation?tab=products` (`moderation.manage`)

- The tab opens on products with an open report, the oldest report first; "All products", "Taken down" and "Has reported reviews" are values of the same filter, beside status, category and search, and all stay in the URL
- Each row shows the owner, open reports and the oldest one's age, status, price, current files and size (video length for a video product) and purchases
- Open a product to read its file versions, reviews and reports. **Dismiss report** closes one report and leaves the product up; **Take down** and **Restore** (ADMIN) each ask for a reason in a confirm; an unknown id shows "Page not found"

### Recordings

**Where:** `/dashboard/<tree>/recordings` (`recordings.read`)

- Filter by status, storage, origin and "Needs attention" (failed, Stream copy expiring within 3 days, or copy attempts near the cap)
- Check that no row shows a link or an object key, and that nothing plays from this page
- Upload sessions show as two lists: live uploads, oldest first, and uploads settled in the last 7 days, newest first; each pages on its own, and the "For" filter narrows both
- Open the page while a row belongs to an organisation, then check that organisation's audit log shows one "Platform operator read recording metadata" entry for the view
- Do the same with only a product file of an organisation's product in view (the "For" filter set to product file): that organisation's log shows the entry; a consultant's own product file adds none

### Support Tickets

**Where:** `/dashboard/staff/[id]/tickets`

- View all support tickets
- Assign tickets to staff members
- Respond to tickets (responses visible to the user)
- Add internal notes (NOT visible to users)
- Track ticket priority (LOW, MEDIUM, HIGH, URGENT)
- Resolve/close tickets

### System health (scheduled jobs)

**Where:** `/dashboard/admin/system-jobs` (`systemJobs.manage`, ADMIN only)

The platform runs 25+ automated jobs. An admin monitors them on System health, which has four tabs: Problems, Backlog (stuck work), Incidents and All jobs. "Run now" on the All jobs tab triggers a manual run; a job that can refund, pay or cancel for people asks for REFUND, PAY or CANCEL first.

| Category         | Jobs                                                                               | What They Do                                               |
| ---------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **Appointments** | auto-complete, cleanup invalid, expire stale, send reminders, reconcile slots      | Keep appointments lifecycle clean                          |
| **Payments**     | abandoned cleanup, reconcile status, sync earnings                                 | Ensure payment records match gateway state                 |
| **Refunds**      | reconcile refunds, cascade to earnings                                             | Track refund completion, reverse earnings                  |
| **Payouts**      | create batch, process, handle stuck, reconcile status, release earnings            | Automate the payout pipeline                               |
| **Recordings**   | transfer-recordings, expire-recordings, reconcile-orphaned-recordings              | Copy recordings from Stream to R2, delete them on schedule |
| **Disputes**     | alert deadlines, handle lost, reconcile                                            | Track dispute windows and outcomes                         |
| **Other**        | auth token cleanup, webhook archival, discount expiration, document reconciliation | General platform hygiene                                   |

### Metrics

**Where:** `/dashboard/staff/metrics` and `/dashboard/admin/metrics` (the same page in both trees)

- One question, whether support is keeping up, for the last 7, 30 or 90 India days ending today; the period is in the URL (`?days=`) and every figure follows it
- First reply within target and Resolved within target, each as a share with what it counted ("92% (184 of 200)")
- Median first reply and median time to resolve in words ("1 h 40 min"), cases opened and resolved, and the share of resolutions reopened within 7 days
- For an admin only: the self-serve figures for the same period and a table by assignee (cases resolved, median first reply). Staff see the team figures alone
- A period with no cases reads "No cases in this period."; no tile prints "0%" or "NaN%"
- IST with the UTC instant in a tooltip is the pass condition on every back-office screen, the support inbox and case workspace included. The same support components on a customer's own Support pages print that customer's profile zone instead

The page holds no revenue, user or session totals: money for a day is on Home's Today line and on Payments with a day range.

### Announcements & Newsletters

**Where:** `/dashboard/admin/announcements` and `/dashboard/<tree>/newsletter`

- Create platform-wide announcements (ADMIN); the list pages 20 at a time
- Triage the newsletter list (ADMIN or STAFF); every send, the test send included, asks for a reason and writes an audit row (ADMIN)

### User Management

**Where:** `/dashboard/<tree>/users`

- View all users by role, 20 a page, newest first
- Search by name/email
- Open User 360: each section loads on its own, so one that fails shows its own error with a retry
- Suspend or ban users from User 360 (ADMIN, with a reason and CANCEL typed; the dialog says how many upcoming bookings are cancelled, or that there are none; more than 15 minutes after signing in it asks you to confirm it's you, then finishes without asking for CANCEL again. The same from a report's page; a warning or a dismissal asks for neither)

### Pricing & referrals

**Where:** `/dashboard/<tree>/referral-credits` (tabs in the URL, `?tab=`)

- Fee schedule: the fees as percentages, one ₹1,000 session priced at them, who proposed and who approved each schedule, and propose and approve (`payments.read`, writes ADMIN); the effective-from time is typed in IST
- Trial pricing (ADMIN): the minimum trial price; Save stays disabled until the amount changes
- Discount codes (ADMIN): create, edit, pause and resume; a used code keeps its code, type and value
- Programme economics, Fee waivers and Credits (`referrals.read`, writes ADMIN); Held referrals is ADMIN only (`referrals.manage`)

---

## 3.8 Admin Dashboard

Admins have everything staff has, plus:

### Approval Payments

**Where:** `/dashboard/admin/appointments?tab=awaiting-payment`

- Manual payment approvals for special cases
- Override payment flows when needed

### Maintenance Mode

**Where:** `/dashboard/admin/maintenance`

- Switch platform to DEGRADED or OFFLINE mode
- Set estimated restoration time
- Bypass secret for internal staff to still access during maintenance
- All users see a maintenance page

### Tax & TDS Management

**Where:** `/dashboard/admin/invoices?tab=tds`, the TDS tab of Invoices & tax (shown while `ENABLE_TDS_ADMIN_VIEW` is on)

- View TDS records
- Manage tax configurations
- Financial year settings

---

## 3.9 Public Pages

These pages are accessible without logging in:

| Page             | URL                                     | Purpose                                                  |
| ---------------- | --------------------------------------- | -------------------------------------------------------- |
| Landing page     | `/`                                     | Homepage with hero, features, experts, testimonials, FAQ |
| Expert directory | `/explore/experts`                      | Browse all consultants                                   |
| Expert profile   | `/explore/experts/[id]`                 | View individual consultant                               |
| Programs         | `/explore/programs`                     | Browse webinars and classes                              |
| Webinar detail   | `/explore/programs/plans/webinars/[id]` | View webinar details                                     |
| Class detail     | `/explore/programs/plans/classes/[id]`  | View class details                                       |
| Blog             | `/blog`                                 | Platform blog                                            |
| About            | `/about`                                | About the platform                                       |
| Pricing          | `/pricing`                              | Pricing information                                      |
| Contact          | `/contactus`                            | Contact form                                             |
| Terms            | `/terms`                                | Terms of service                                         |
| Privacy          | `/privacy`                              | Privacy policy                                           |
| Refund policy    | `/refund`                               | Refund policy                                            |
| Use cases        | `/use-cases/*`                          | Career switchers, students, mentorship                   |
| Referral link    | `/r/[code]`                             | Apply referral code                                      |

---

# Part 4: Key Workflows (Visual Guides)

## Complete Booking Lifecycle (End-to-End)

```mermaid
graph TD
    A["1. DISCOVER<br/>Consultee browses experts<br/>/explore/experts"] --> B["2. SELECT<br/>Chooses consultant + plan"]
    B --> C["3. BOOK<br/>Selects time slot"]
    C --> D["4. REQUEST (optional)<br/>Sends request to consultant<br/>or proceeds to checkout"]
    D --> E["5. PAY<br/>Razorpay/Stripe checkout"]
    E --> F["6. CONFIRM<br/>Appointment created<br/>Email sent to both"]
    F --> G["7. REMIND<br/>24h + 1h before session<br/>reminders sent"]
    G --> H["8. SESSION<br/>Video call via Stream.io<br/>Recording if enabled"]
    H --> I["9. REVIEW<br/>Consultee rates & reviews<br/>the session"]
    I --> J["10. EARN<br/>Consultant earnings created<br/>PENDING status"]
    J --> K["11. HOLD<br/>Dispute protection window"]
    K --> L["12. PAYOUT<br/>Money sent to consultant<br/>bank/UPI"]
```

## Document Review Workflow

```mermaid
graph TD
    A[Consultee uploads document<br/>Resume, code, legal doc, etc.] --> B[Status: PENDING]
    B --> C[Consultant sees document<br/>in their dashboard]
    C --> D[Consultant starts review<br/>Status: IN_REVIEW]
    D --> E{Decision}
    E -->|Looks good| F[Status: APPROVED]
    E -->|Has issues| G[Status: NEEDS_REVISION<br/>Feedback provided]
    E -->|Not acceptable| H[Status: REJECTED<br/>Reason provided]
    G --> I[Consultee revises<br/>and resubmits]
    I --> B
```

## Trial to Subscription Conversion

```mermaid
graph TD
    A[Consultant enables a trial<br/>on subscription plan] --> B[Consultee requests trial]
    B --> C[Consultant approves trial<br/>Status: SCHEDULED]
    C --> D[Trial session conducted<br/>30 or 60 minutes]
    D --> E[Status: COMPLETED]
    E --> F{Consultee subscribes?}
    F -->|Yes| G[Status: CONVERTED<br/>Paid subscription starts]
    F -->|No| H[Trial ends<br/>No conversion]
```

## Recording Lifecycle

```mermaid
graph TD
    A[Session starts with<br/>recording enabled] --> B[Status: RECORDING<br/>Stored on Stream S3]
    B --> C[Session ends<br/>Status: PROCESSING]
    C --> D[Processing complete<br/>Status: READY]
    D --> E[Playable from Stream S3<br/>for 14 days]
    E --> G[transfer-recordings copies it<br/>Status: TRANSFERRING]
    G --> H[Stored in Cloudflare R2<br/>Status: AVAILABLE]
    E --> X[Stream URL lapses uncopied<br/>Status: EXPIRED]
    H --> I[Retention deadline passes<br/>expire-recordings marks EXPIRED]
```

---

# Part 5: Testing Checklists

Use these checklists to systematically test every feature. Check off each item as you verify it works.

## Consultee Testing Checklist

- [ ] Sign up as consultee
- [ ] Complete consultee onboarding
- [ ] Browse expert directory (`/explore/experts`)
- [ ] Filter experts by domain/tags
- [ ] View a consultant's public profile
- [ ] See consultant's available slots
- [ ] Book a consultation (full checkout)
- [ ] Apply a discount code at checkout
- [ ] Apply referral credits at checkout
- [ ] Complete payment via Razorpay
- [ ] Receive booking confirmation email
- [ ] See appointment in dashboard
- [ ] Join a video call
- [ ] Use screen sharing in a call
- [ ] Use in-call chat
- [ ] Send a message via Chat
- [ ] Confirm the composer has no attachment button and rejects dropped or pasted files
- [ ] Leave a review after session
- [ ] Upload a document for review
- [ ] Subscribe to a subscription plan
- [ ] Request a trial session
- [ ] Register for a webinar
- [ ] Enroll in a class
- [ ] Open a full webinar or class and confirm it shows "Sold out" and cannot be bought
- [ ] View payment history
- [ ] Download an invoice
- [ ] View referral credits balance
- [ ] Access resources/materials from a booking
- [ ] Submit a support ticket
- [ ] Change password
- [ ] Update profile settings

## Consultant Testing Checklist

- [ ] Sign up as consultant
- [ ] Complete full onboarding flow (10 steps)
- [ ] Update profile (bio, headline, social links)
- [ ] Upload profile image
- [ ] Create a consultation plan
- [ ] Create a subscription plan (with trial enabled)
- [ ] Create a webinar
- [ ] Create a class with curriculum
- [ ] Set weekly availability slots
- [ ] Set custom availability slots
- [ ] Create an overnight slot (timezone edge case)
- [ ] View your public profile at `/explore/experts/[id]`
- [ ] Receive and approve a consultation request
- [ ] Receive and reject a request (with reason)
- [ ] Conduct a video session
- [ ] Enable and check session recording
- [ ] Review a document uploaded by consultee
- [ ] Upload materials to a plan
- [ ] Invite a collaborator to a webinar
- [ ] Set revenue split with collaborator
- [ ] Accept a collaboration invitation (from another account)
- [ ] View earnings dashboard
- [ ] Set up payout account (bank/UPI)
- [ ] Enter tax information (PAN)
- [ ] View payout history
- [ ] Generate a referral code
- [ ] Customize referral code
- [ ] Approve a trial session request
- [ ] Check trial conversion tracking
- [ ] Use Chat to message a consultee
- [ ] View recordings
- [ ] View analytics

## Staff Testing Checklist

- [ ] Access staff dashboard
- [ ] View all platform payments
- [ ] Approve a support refund of ₹5,000 or less on a case, and check that its audit row (`support.refund.review`) names you
- [ ] On a case, review a cash refund larger than what the dialog says is left of your ₹30,000 rolling limit: the dialog says an admin sends it and its confirm button stays off
- [ ] Cancel a booking for the platform within your limits: the dialog asks you to type CANCEL before it cancels
- [ ] On a class series page, "Cancel for host" asks you to type CANCEL, because it cancels the session for every attendee
- [ ] View dispute details
- [ ] On Payouts, check that no Approve, Reject, Earnings or Organisations is offered
- [ ] View moderation reports
- [ ] Take moderation action (warn, remove, suspend)
- [ ] Verify a consultant profile
- [ ] Reject a profile with feedback
- [ ] Moderate a review
- [ ] Handle a support ticket
- [ ] Add internal notes to a ticket
- [ ] Respond to a support ticket
- [ ] Create an announcement
- [ ] View all users
- [ ] View a mentorship's status on the Mentorships tab of Payments
- [ ] Open Metrics and see the platform totals and the support-queue figures
- [ ] Check that a time on a back-office page shows IST and its tooltip shows UTC
- [ ] On Appointments, page through "Sessions that need a decision", sort it by Lost and by Waiting since, and check that each row names the booking, the expert and the learner (or the attendee count) and opens that booking when clicked
- [ ] Open a booking's drawer and check that "Scheduled At" and every session print the same IST time, with UTC on hover
- [ ] Filter Appointments by Trial, and find a cancelled trial under Issues and a scheduled one under Scheduled
- [ ] Check that a booking's timeline lists an answered reschedule once as "Proposed" and once as its answer, with no "approved → approved" row
- [ ] On Money, check that Payments, Refunds and Disputes name the buyer and the booking on every row, and that the names match the payment in the database
- [ ] Page each money list to its last page and check that the "1–20 of N" total matches a count in the database
- [ ] As STAFF, open the payments and refunds API responses in the network panel and check that no `payerVpaHash`, `payerPhoneHash`, `metadata` or `failureReason` appears, and that the disputes list carries no buyer email
- [ ] Check that the Audit log names the person and the booking a row points at, and falls back to the kind and id for anything else
- [ ] On Payouts, page "Awaiting approval", export the list as CSV with a filter applied and check the file is named with today's IST date and its row count matches the list's total
- [ ] On Trace, open a booking trace and check that the form shows "Booking id" and the id, the summary lists Booking once and names the customer, and the timeline fits its card
- [ ] On Moderation, page the reports and the reviews past their first page, and check "1–N of total" matches a count in the database
- [ ] Dismiss a report with a reason and find its `OpsActionLog` row (`moderation.action.NO_ACTION`) with your name, the reason and the status before and after
- [ ] As STAFF, check that Suspend, Ban and Lift ban are not offered, and that an anonymous review names its author under "Anonymous to the public"
- [ ] On Verification, page the expert queue, decide a request with a reason, and check the network panel shows no document `fileUrl` in the list
- [ ] On Feedback and Announcements, page past the first page; on the Leads tab of Organizations, check that a failed load says so instead of "No leads in this view"
- [ ] Open a support case and check that every message time reads IST with UTC on hover; sign in as a seed learner whose profile zone is not IST and check the same case reads in their zone with no IST label
- [ ] Filter the support inbox by one day and check the cases created between 00:00 and 23:59 IST that day are the ones listed

## Admin Testing Checklist

- [ ] All staff checklist items
- [ ] Open Metrics in the admin tree and check the all-time totals match the staff tree
- [ ] Check "this month (IST)" revenue against a SQL read cut at 00:00 IST
- [ ] Change the trial-price floor (ADMIN passes; a STAFF account gets 403) and restore the value
- [ ] Process approval payments
- [ ] Enable maintenance mode
- [ ] Disable maintenance mode
- [ ] Verify bypass secret works during maintenance
- [ ] Run a system job manually (System health, All jobs tab); Process payouts keeps Run now off until you type PAY, Settle platform incidents until you type REFUND (both also ask you to sign in again after 15 minutes), and "Run check now" on Reconcile pending refunds until you type REFUND
- [ ] View system job execution history (a job's row on the All jobs tab)
- [ ] View TDS records
- [ ] On the TDS tab of Invoices & tax, check that the financial year selected on load is the one open in India, run the `tds-return-draft` job for a quarter that has records, record its filing dated today, and check that the dialog names that export, that it is stored as that calendar day at 00:00 UTC and that a quarter with no export records none
- [ ] Check that a refund above ₹25,000 runs at once for an admin, with the typed confirm, and that Payouts has no Approvals tab
- [ ] Submit dispute evidence
- [ ] On the Earnings tab of Payouts, check that every row names the buyer and the booking, and that the names match the payment in the database
- [ ] More than 15 minutes after signing in, Cancel whole series on a class: after you type CANCEL the app asks you to sign in again, then cancels without asking for the word a second time
- [ ] Approve a consultant payout you created yourself; at ₹10,000 or more the dialog shows a red banner and keeps Approve off until you type APPROVE, and nothing on the page mentions a second admin
- [ ] Check each typed word holds its confirm off until typed: REFUND on a refund or support refund approval of ₹10,000 or more and on a large parked capture's "Refund to source", CANCEL on Cancel booking and Cancel whole series, OFFLINE on Start offline mode, APPROVE on a fee schedule; each dialog's banner says what happens and whether it can be undone
- [ ] As an ADMIN who is not on the class, Cancel whole series shows the paid seats and the total refund before you confirm, then cancels the class; afterwards neither the series page nor the booking page offers a cancel
- [ ] While live payouts are off, every payout approval dialog (Payouts, Payouts › Organisations and the organisation's own Payouts page) says the money is held until transfers go live
- [ ] On a class series page, "Refund missed session" asks for REFUND and "Cancel for host" asks for CANCEL whatever the amount; on System health › Incidents, "Declare" and "Settle now" ask for REFUND; Set outcome on a class or webinar session asks for REFUND for an outcome that voids it and says how many paid seats are refunded and how many are left for a person; "Expire and refund" on an unbooked plan asks for no word (one learner)
- [ ] On the Organisations tab of Payouts, check the line on which payouts need your approval names the amount and the days, and that the Approve dialog says only who approved it for the organisation, or created it as a member, cannot approve it; co-approve a payout you started from the back office after typing APPROVE
- [ ] On Organizations, check that dates read as IST dates (not `9/14/2026`) and that the SSO approvals and the verification queue page past their first page
- [ ] On the Fee schedule tab of Pricing & referrals, propose a schedule as a percentage with an IST effective-from time, then approve it yourself at once by typing APPROVE (any ADMIN may, its author included); check the worked example against a real ₹1,000 booking
- [ ] Send a newsletter test with a reason and find its audit row (`newsletter.broadcast`)
- [ ] Manage platform configuration

## Cross-Role Scenarios

- [ ] Consultee books → Consultant receives → Session happens → Review left → Earnings appear → Payout processed
- [ ] Consultee applies discount code → Price reduces correctly → Payment processes correctly
- [ ] Consultant creates webinar → Consultee registers → Webinar fills up → Another consultee sees it as sold out
- [ ] Consultant invites collaborator → Collaborator accepts → Session conducted → Revenue splits correctly
- [ ] Consultee requests trial → Consultant approves → Trial happens → Consultee converts to paid subscription
- [ ] Consultee uploads document → Consultant reviews → Marks as "Needs Revision" → Consultee resubmits → Consultant approves
- [ ] Consultee reports a review → Staff reviews report → Takes action → Reporter notified
- [ ] Payment fails → Error page shown → No booking created → Consultee can retry
- [ ] Refund processed → Consultant earnings reversed → Consultee receives money back
- [ ] Recording is copied from Stream to R2 by the next `transfer-recordings` run and plays through the in-app player

---

# Part 6: Key Data Models (Simplified)

## Core Entity Relationships

```mermaid
erDiagram
    USER ||--o| CONSULTANT_PROFILE : "has (if consultant)"
    USER ||--o| CONSULTEE_PROFILE : "has (if consultee)"
    USER ||--o| STAFF_PROFILE : "has (if staff)"
    USER ||--o| ADMIN_PROFILE : "has (if admin)"

    CONSULTANT_PROFILE ||--o{ CONSULTATION_PLAN : creates
    CONSULTANT_PROFILE ||--o{ SUBSCRIPTION_PLAN : creates
    CONSULTANT_PROFILE ||--o{ WEBINAR_PLAN : creates
    CONSULTANT_PROFILE ||--o{ CLASS_PLAN : creates

    CONSULTATION_PLAN ||--o{ CONSULTATION_BOOKING : "booked as"
    SUBSCRIPTION_PLAN ||--o{ SUBSCRIPTION_BOOKING : "booked as"
    WEBINAR_PLAN ||--o{ WEBINAR_BOOKING : "booked as"
    CLASS_PLAN ||--o{ CLASS_BOOKING : "booked as"

    CONSULTATION_BOOKING ||--|| APPOINTMENT : creates
    SUBSCRIPTION_BOOKING ||--|| APPOINTMENT : creates
    WEBINAR_BOOKING ||--|| APPOINTMENT : creates
    CLASS_BOOKING ||--|| APPOINTMENT : creates

    APPOINTMENT ||--o{ SLOT_OF_APPOINTMENT : "has time slots"
    APPOINTMENT ||--o| MEETING_SESSION : "has video session"
    APPOINTMENT ||--o{ APPOINTMENT_DOCUMENT : "has documents"
    MEETING_SESSION ||--o{ RECORDING : "produces recordings"

    PAYMENT ||--|| APPOINTMENT : "pays for"
    PAYMENT ||--o| REFUND : "may have"
    PAYMENT ||--o| DISPUTE : "may have"

    CONSULTANT_PROFILE ||--o{ CONSULTANT_EARNINGS : earns
    CONSULTANT_EARNINGS ||--o| PAYOUT : "paid via"

    WEBINAR_PLAN ||--o{ COLLABORATOR : "has collaborators"
    CLASS_PLAN ||--o{ COLLABORATOR : "has collaborators"

    USER ||--o| REFERRAL_CODE : "has referral code"
    REFERRAL_CODE ||--o{ REFERRAL : "tracks referrals"
    USER ||--o{ REFERRAL_CREDIT : "has credits"
```

## Key Status Enums Reference

| Entity                   | Statuses                                                                          | Meaning                                   |
| ------------------------ | --------------------------------------------------------------------------------- | ----------------------------------------- |
| **Payment**              | PENDING → SUCCEEDED / FAILED / EXPIRED                                            | Payment processing lifecycle              |
| **Refund**               | PENDING → SUCCEEDED / FAILED / CANCELLED                                          | Refund processing                         |
| **Dispute**              | NEEDS_RESPONSE → UNDER_REVIEW → WON / LOST / CHARGE_REFUNDED                      | Chargeback lifecycle                      |
| **Earnings**             | PENDING → HELD → READY → PAID / REFUNDED                                          | Consultant money lifecycle                |
| **Payout**               | PENDING → APPROVED → PROCESSING → COMPLETED / FAILED                              | Money transfer to bank                    |
| **Request**              | PENDING → APPROVED → SCHEDULED → COMPLETED / REJECTED / CANCELLED / EXPIRED       | Booking request lifecycle                 |
| **Trial**                | PENDING → SCHEDULED → COMPLETED → CONVERTED / CANCELLED / REJECTED                | Trial lifecycle                           |
| **Window interest**      | WAITING → NOTIFIED → BOOKED / EXPIRED                                             | "Notify me if this time opens" (1:1 only) |
| **Document Review**      | PENDING → IN_REVIEW → APPROVED / REJECTED / NEEDS_REVISION                        | Document review workflow                  |
| **Recording**            | RECORDING → PROCESSING → READY → TRANSFERRING → AVAILABLE / FAILED / EXPIRED      | Recording storage lifecycle               |
| **Profile Verification** | PENDING → APPROVED / REJECTED / NEEDS_INFO                                        | Consultant verification                   |
| **Moderation Report**    | PENDING → UNDER_REVIEW → DISMISSED / ACTION_TAKEN / ESCALATED                     | Content moderation                        |
| **Support Ticket**       | OPEN → IN_PROGRESS → RESOLVED / CLOSED                                            | Support workflow                          |
| **Collaborator**         | PENDING → ACCEPTED / DECLINED / EXPIRED / REMOVED; ACCEPTED → REMOVED / WITHDRAWN | Collaboration invitation                  |

---

# Part 7: Glossary

| Term                | Meaning                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------- |
| **GMV**             | Gross Merchandise Value — total value of all transactions on the platform                            |
| **MAC**             | Monthly Active Consultants — consultants who complete at least 1 session per month                   |
| **MRR**             | Monthly Recurring Revenue — revenue from subscriptions that recur each month                         |
| **Commission**      | Platform fee (10-20% of each transaction)                                                            |
| **TDS**             | Tax Deducted at Source — Indian tax law requiring 10% deduction on consultant payouts (Section 194J) |
| **PAN**             | Permanent Account Number — Indian tax ID required for TDS compliance                                 |
| **GST**             | Goods and Services Tax — 18% tax on services in India                                                |
| **UPI**             | Unified Payments Interface — instant payment system in India (0% gateway fee!)                       |
| **Stream.io**       | Third-party service providing video calling and chat functionality                                   |
| **Razorpay**        | Indian payment gateway (UPI, cards, netbanking)                                                      |
| **Stripe**          | International payment gateway (cards, ACH, SEPA)                                                     |
| **Supabase**        | Open-source Firebase alternative providing database (PostgreSQL) and file storage                    |
| **BetterAuth**      | Authentication library used for login/signup                                                         |
| **Novu**            | Notification infrastructure for in-app notifications                                                 |
| **Resend**          | Email delivery service for transactional emails                                                      |
| **Upstash Redis**   | Serverless Redis used for caching and rate limiting                                                  |
| **Webhook**         | HTTP callback — payment gateways send these to confirm payment status                                |
| **Cron Job**        | Scheduled task that runs periodically (e.g., every hour) to maintain platform health                 |
| **Idempotency Key** | Unique identifier ensuring an operation only executes once (prevents double payments/payouts)        |
| **Cold Storage**    | Recording storage in Cloudflare R2 until the retention deadline vs temporary Stream S3 (14 days)     |
| **RBAC**            | Role-Based Access Control — different features visible based on user role                            |
| **UTC**             | Coordinated Universal Time — all time slots stored in UTC, converted to local time for display       |
| **Hold Period**     | Time between payment and payout eligibility (dispute protection window)                              |
| **Consultee**       | A user who books sessions (the buyer/client)                                                         |
| **Consultant**      | A user who provides sessions (the expert/seller)                                                     |
| **Plan**            | A service offering created by a consultant (has pricing, description, etc.)                          |
| **Slot**            | A time window when a consultant is available for booking                                             |
| **Appointment**     | A confirmed booking between consultant and consultee                                                 |
| **Payout Batch**    | A group of payouts processed together (usually monthly)                                              |

---

## What's Next?

After reading this playbook:

1. **Set up your local dev environment** (Part 2)
2. **Create test accounts** for all 4 roles
3. **Walk through the testing checklists** (Part 5) — this is the best way to learn
4. **Ask questions!** No question is too basic. Better to ask than to assume.

Welcome to the team!
