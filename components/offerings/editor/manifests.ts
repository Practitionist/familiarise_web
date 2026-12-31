/**
 * The four offering manifests.
 *
 * Read this file as a diff between the types. Everything the four share is a
 * shared constant, so a change to Basics or Positioning lands on all four at
 * once and cannot be applied to three of them by accident — which is exactly
 * how imageUrl ended up on two forms out of four.
 */

import {
  BookOpen,
  CalendarRange,
  FileText,
  Gift,
  IndianRupee,
  Layers,
  MessageSquareQuote,
  Video,
} from "lucide-react";
import {
  LOWEST_MIN_SEATS,
  MAX_GROUP_SESSION_PARTICIPANTS,
} from "@/lib/events/capacity";
import {
  MIN_SEATS_ASK_HOURS,
  MIN_SEATS_DECIDE_HOURS,
} from "@/lib/booking/min-seats-rules";
import { newExpertHoldCopy } from "@/lib/dashboard/hold-copy";
import { DIGITAL_PRODUCT_MIN_PAID_PRICE_PAISE } from "@/lib/payments/pricing/floors";
import { PAYOUT_CONSTANTS } from "@/lib/payments/payouts/constants";
import { TRIAL_DURATION_MINUTES } from "@/schemas/trial-length";
import {
  classPriceLead,
  mentorshipPriceLead,
  sessionPriceLead,
  webinarPriceLead,
} from "./price-lead";
import type { FieldSpec, OfferingManifest, SectionSpec } from "./manifest";

/** Identity and framing. Identical for all four types. */
const basicsSection = (noun: string): SectionSpec => ({
  id: "basics",
  title: "Basics",
  description: `What this ${noun} is and who it is for.`,
  icon: FileText,
  fields: [
    {
      name: "title",
      kind: "text",
      label: "Title",
      placeholder: `e.g. Career strategy ${noun}`,
      description: "Keep it short and specific.",
      required: true,
      span: 6,
    },
    {
      name: "subtitle",
      kind: "text",
      label: "Subtitle",
      description: "One line that appears under the title.",
      span: 6,
    },
    {
      name: "description",
      kind: "textarea",
      label: "Description",
      placeholder: `Describe what someone gets from this ${noun}.`,
      description:
        "Two or three sentences on who this is for and what they get.",
      required: true,
      span: 6,
    },
    {
      // All four Prisma models carry imageUrl; only webinar and class ever
      // rendered an uploader, so consultation and mentorship could never
      // have a cover image at all.
      name: "imageUrl",
      kind: "image",
      label: "Cover image",
      description: "Shown on the offering card and detail page.",
      span: 6,
    },
    { name: "languageLevel", kind: "languageLevel", label: "", span: 6 },
    {
      name: "topics",
      kind: "stringList",
      label: "Topics",
      itemNoun: "topics",
      maxItems: 10,
      description: "Helps people find this in search.",
      required: true,
      span: 6,
    },
  ],
});

/** Everything an offering promises. Identical for all four types. */
const contentSection = (noun: string): SectionSpec => ({
  id: "content",
  title: "Content",
  description: `What someone learns or receives from this ${noun}.`,
  icon: BookOpen,
  fields: [
    {
      name: "learningOutcomes",
      kind: "learningOutcomes",
      label: "Learning outcomes",
      maxItems: 10,
      required: true,
      span: 6,
    },
    {
      name: "prerequisites",
      kind: "textarea",
      label: "Prerequisites",
      description: "What someone should already know. Leave blank if none.",
      span: 6,
    },
    {
      name: "materialProvided",
      kind: "textarea",
      label: "Material provided",
      description: "Anything they take away.",
      span: 6,
    },
    {
      name: "targetAudience",
      kind: "stringList",
      label: "Who this is for",
      itemNoun: "audiences",
      maxItems: 6,
      span: 6,
    },
    {
      name: "whatsIncluded",
      kind: "stringList",
      label: "What's included",
      itemNoun: "items",
      maxItems: 10,
      span: 6,
    },
  ],
});

/**
 * The plan's files, identical for all four types. On an org-owned plan each
 * file the org changed says so (#1851 decision 8).
 */
const materialsSection: SectionSpec = {
  id: "materials",
  title: "Materials",
  description: "Files attached to this offering.",
  icon: FileText,
  fields: [],
  slot: "materials",
};

/** Buyer questions. Identical for all four types; rendered by the FAQ editor. */
const faqSection: SectionSpec = {
  id: "faq",
  title: "FAQ",
  description: "Answer the questions people ask before buying.",
  icon: MessageSquareQuote,
  fields: [],
  slot: "faq",
  slotFields: ["faqs"],
};

/**
 * Group events only.
 *
 * The collaborator model (co-host, moderator, teaching assistant) exists for
 * webinars and classes and nowhere else — CollaboratorsTab's own planType is
 * `"webinar" | "class"`. Offering the section on a consultation would render an
 * empty panel promising something the data model cannot store.
 */
const collaboratorsSection: SectionSpec = {
  id: "collaborators",
  title: "Collaborators",
  description: "Other experts delivering alongside you.",
  icon: Layers,
  fields: [],
  slot: "collaborators",
};

const supportLevelField = {
  name: "emailSupport",
  kind: "select" as const,
  label: "Email support",
  span: 2 as const,
  options: [
    { value: "GENERAL", label: "General (48h response)" },
    { value: "PRIORITY", label: "Priority (24h response)" },
    { value: "DEDICATED", label: "Dedicated (same day)" },
  ],
};

/**
 * Shared pricing fields. Mentorship and class pricing were line-identical
 * blocks (Sonar flags the copy past 30 lines), so the common fields live
 * here once: span varies, so these are factories, not consts.
 */
const priceField = (
  span: 2 | 3,
  copy: Pick<FieldSpec, "description" | "leadFor">,
): FieldSpec => ({
  name: "price",
  kind: "price",
  label: "Price (₹)",
  ...copy,
  required: true,
  span,
});

/** When a mentorship's expert is paid: the mentorship hold, and the new-expert days on top. */
const MENTORSHIP_PAY_NOTE = `You're paid for each week after its sessions are delivered and a ${PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS.MENTORSHIP / 24}-day hold, in the Tuesday payout after that. ${newExpertHoldCopy()}`;

/** When a class's expert is paid: for each session held, and the new-expert days on top. */
const CLASS_PAY_NOTE = `You're paid for each session after it is held and a ${PAYOUT_CONSTANTS.CLASS_SESSION_HOLD_HOURS / 24}-day hold, in the Tuesday payout after that. ${newExpertHoldCopy()}`;

const durationHoursField = (span: 2 | 3): FieldSpec => ({
  name: "durationInHours",
  kind: "number",
  label: "Duration (hours)",
  min: 0.5,
  step: 0.5,
  description: "Hours per session, in 30-minute steps, up to 8.",
  required: true,
  span,
});

const durationMonthsField: FieldSpec = {
  name: "durationInMonths",
  kind: "number",
  label: "Duration (months)",
  min: 1,
  step: 1,
  description: "Whole months, from 1 to 24.",
  required: true,
  span: 2,
};

/** A 1:1 plan's length: weeks for new plans, months for plans sold in months. */
const planLengthField: FieldSpec = {
  name: "durationInWeeks",
  kind: "planLength",
  label: "Plan length",
  required: true,
  span: 6,
};

const sessionsPerWeekField: FieldSpec = {
  name: "sessionsPerWeek",
  kind: "number",
  label: "Sessions per week",
  min: 1,
  max: 7,
  step: 1,
  description: "From 1 to 7 sessions a week.",
  required: true,
  span: 2,
};

const maxParticipantsField: FieldSpec = {
  name: "maxParticipants",
  kind: "number",
  label: "Max participants",
  min: 1,
  max: MAX_GROUP_SESSION_PARTICIPANTS,
  step: 1,
  description: `From 1 to ${MAX_GROUP_SESSION_PARTICIPANTS} people.`,
  required: true,
  span: 2,
};

/** What the host may share; it moves the lowest price in the price field above it. */
const screenShareField: FieldSpec = {
  name: "screenShare",
  kind: "select",
  label: "Screen sharing",
  description:
    "Choose a sharper screen for small text, such as code or spreadsheets. It raises the lowest price. After someone pays, you can raise it but not lower it.",
  required: true,
  span: 3,
  options: [
    { value: "NONE", label: "None, camera only" },
    { value: "P720", label: "Standard (720p)" },
    { value: "P1080", label: "Sharp (1080p)" },
    { value: "P1440", label: "Ultra (1440p)" },
  ],
};

/** The fewest paid seats the host runs for. */
const minSeatsField: FieldSpec = {
  name: "minSeats",
  kind: "number",
  label: "Minimum people",
  min: LOWEST_MIN_SEATS,
  max: MAX_GROUP_SESSION_PARTICIPANTS,
  step: 1,
  description: `Leave empty to run with any number, or set ${LOWEST_MIN_SEATS} or more. If fewer have paid ${MIN_SEATS_ASK_HOURS / 24} days before it starts, we ask you what to do. With no answer ${MIN_SEATS_DECIDE_HOURS / 24} days before, we cancel it and refund everyone.`,
  span: 3,
};

/** The sold-out "Notify me" list: on by default, capped at the room's ceiling. */
const waitlistFields: FieldSpec[] = [
  {
    name: "waitlistEnabled",
    kind: "switch",
    label: "Take a waitlist when sold out",
    description:
      "Learners can ask to be notified. When a seat frees, everyone waiting hears at once and the first to pay gets it.",
    span: 3,
  },
  {
    name: "waitlistMax",
    kind: "number",
    label: "Waitlist size",
    min: 1,
    max: MAX_GROUP_SESSION_PARTICIPANTS,
    step: 1,
    description: `Leave empty for up to ${MAX_GROUP_SESSION_PARTICIPANTS} people.`,
    span: 3,
    shownWhen: "waitlistEnabled",
  },
];

/**
 * Mentorship has no 30-minute-step refine on this column (ClassPlan does,
 * #1071), so the copy differs and stays a parameter rather than a shared
 * string that would lie on one of the two types.
 */
const sessionDurationField = (description: string): FieldSpec => ({
  name: "sessionDurationInHours",
  kind: "number",
  label: "Session duration (hours)",
  min: 0.5,
  step: 0.5,
  description,
  required: true,
  span: 2,
});

/** Recording promises. No certificate is offered: none is ever issued. */
const extrasSection = (recordingFields: FieldSpec[] = []): SectionSpec => ({
  id: "extras",
  title: "Extras",
  description: "Recordings.",
  icon: Video,
  fields: [
    {
      name: "recordingEnabled",
      kind: "switch",
      label: "Record sessions",
      description:
        "Sessions can be recorded for attendees to revisit. The host starts recording during a session, subject to consent.",
      span: 3,
    },
    ...recordingFields,
  ],
});

/**
 * The mentorship trial the API has always accepted
 * (schemas/plans.ts) but no form could set. The price is edited in whole
 * rupees like `price`; the service converts it to paise.
 */
const trialSection: SectionSpec = {
  id: "trial",
  title: "Trial",
  description: "One short paid or free session before someone subscribes.",
  icon: Gift,
  fields: [
    {
      name: "trialEnabled",
      kind: "switch",
      label: "Offer a trial session",
      description:
        "Learners pick a time from your open hours; the trial then shows in Appointments.",
      span: 6,
    },
    {
      name: "trialDurationMinutes",
      kind: "minutesChoice",
      label: "Trial length",
      minuteChoices: TRIAL_DURATION_MINUTES,
      span: 3,
    },
    {
      name: "trialPrice",
      kind: "number",
      label: "Trial price (₹)",
      min: 0,
      step: 1,
      description: "Whole rupees. Use ₹0 for a free trial.",
      span: 3,
    },
  ],
};

export const CONSULTATION_MANIFEST: OfferingManifest = {
  type: "consultation",
  noun: "consultation",
  sections: [
    basicsSection("consultation"),
    {
      id: "pricing",
      title: "Pricing",
      icon: IndianRupee,
      fields: [
        priceField(3, { leadFor: sessionPriceLead }),
        durationHoursField(3),
        screenShareField,
      ],
    },
    contentSection("consultation"),
    extrasSection(),
    materialsSection,
    faqSection,
  ],
};

export const MENTORSHIP_MANIFEST: OfferingManifest = {
  type: "mentorship",
  noun: "mentorship",
  sections: [
    basicsSection("mentorship"),
    {
      id: "pricing",
      title: "Pricing & cadence",
      icon: IndianRupee,
      fields: [
        priceField(2, {
          description: MENTORSHIP_PAY_NOTE,
          leadFor: mentorshipPriceLead,
        }),
        sessionsPerWeekField,
        sessionDurationField("Hours per session, from 30 minutes to 4 hours."),
        planLengthField,
        screenShareField,
        supportLevelField,
      ],
    },
    trialSection,
    contentSection("mentorship"),
    extrasSection(),
    {
      id: "roadmap",
      title: "Session roadmap",
      description: "What each session covers.",
      icon: CalendarRange,
      fields: [],
      slot: "roadmap",
      slotFields: ["mentorshipContents"],
    },
    materialsSection,
    faqSection,
  ],
};

export const WEBINAR_MANIFEST: OfferingManifest = {
  type: "webinar",
  noun: "webinar",
  sections: [
    basicsSection("webinar"),
    {
      id: "pricing",
      title: "Pricing & capacity",
      icon: IndianRupee,
      fields: [
        priceField(2, { leadFor: webinarPriceLead }),
        durationHoursField(2),
        maxParticipantsField,
        screenShareField,
        minSeatsField,
        ...waitlistFields,
      ],
    },
    contentSection("webinar"),
    extrasSection([
      {
        name: "shareRecordingsWithAllAttendees",
        kind: "switch",
        label: "Share recordings with attendees of every run",
        description:
          "When off, attendees see only the recordings of the run they joined.",
        span: 3,
        shownWhen: "recordingEnabled",
      },
    ]),
    {
      id: "sessions",
      title: "Sessions",
      description: "A webinar goes live once it has a scheduled time.",
      icon: CalendarRange,
      fields: [
        {
          // Required to publish. The old create path let an unparseable value
          // through and silently produced a webinar with no session at all.
          name: "scheduledAt",
          kind: "sessionTime",
          durationName: "durationInHours",
          label: "Scheduled for",
          description:
            "Required before publishing. Pick a time below; it must be on the half hour and at least an hour away.",
          required: true,
          span: 6,
        },
      ],
    },
    collaboratorsSection,
    materialsSection,
    faqSection,
  ],
};

export const CLASS_MANIFEST: OfferingManifest = {
  type: "class",
  noun: "class",
  sections: [
    basicsSection("class"),
    {
      id: "pricing",
      title: "Pricing & cadence",
      icon: IndianRupee,
      fields: [
        priceField(2, {
          description: CLASS_PAY_NOTE,
          leadFor: classPriceLead,
        }),
        durationMonthsField,
        maxParticipantsField,
        sessionsPerWeekField,
        // Was hardcoded to 1 in the dialog and never rendered, so every class
        // was a one-hour-session class regardless of what its plan said.
        sessionDurationField("Hours per session, in 30-minute steps, up to 4."),
        supportLevelField,
        screenShareField,
        minSeatsField,
        ...waitlistFields,
      ],
    },
    contentSection("class"),
    extrasSection(),
    {
      id: "sessions",
      title: "Sessions",
      description:
        "You set the session times after saving, on the next screen. Learners can enrol once every session has a time.",
      icon: CalendarRange,
      fields: [
        {
          // #1819 — empty keeps enrolment closing when session 1 starts.
          name: "lateJoinUntilSession",
          kind: "number",
          label: "Let learners join until session N",
          min: 1,
          step: 1,
          description:
            "Leave empty to close enrolment when session 1 starts. A late joiner pays only for the sessions left.",
          span: 3,
        },
        {
          name: "lateJoinersGetPastRecordings",
          kind: "switch",
          label: "Share past recordings with members who join late",
          description:
            "When off, a late joiner sees recordings only from the sessions after they joined.",
          span: 3,
        },
      ],
    },
    {
      id: "curriculum",
      title: "Curriculum",
      description: "What each session covers.",
      icon: CalendarRange,
      fields: [],
      slot: "curriculum",
      slotFields: ["classContents"],
    },
    collaboratorsSection,
    materialsSection,
    faqSection,
  ],
};

/** A standalone file sale: listing, price and files; no calendar, no FAQ. */
export const DIGITAL_PRODUCT_MANIFEST: OfferingManifest = {
  type: "digital-product",
  noun: "digital product",
  sections: [
    {
      id: "details",
      title: "Details",
      description: "What buyers download, why they want it and its price.",
      icon: FileText,
      fields: [
        {
          name: "title",
          kind: "text",
          label: "Title",
          placeholder: "e.g. Interview prep workbook",
          required: true,
          span: 6,
        },
        {
          name: "subtitle",
          kind: "text",
          label: "Subtitle",
          description: "One line that appears under the title.",
          span: 6,
        },
        {
          name: "description",
          kind: "markdown",
          label: "Description",
          placeholder: "What is inside, who it is for and how to use it.",
          description:
            "Select text and press a button to format it. Buyers see bold, italics, headings, lists and links.",
          required: true,
          span: 6,
        },
        {
          name: "category",
          kind: "select",
          label: "Category",
          description:
            "Decides which file types fit. It is fixed once the product is published.",
          required: true,
          span: 3,
          options: [
            { value: "DOCUMENT", label: "Document or e-book" },
            { value: "TEMPLATE", label: "Template" },
            { value: "ARCHIVE", label: "ZIP bundle" },
            { value: "IMAGE", label: "Images" },
            { value: "AUDIO", label: "Audio" },
            { value: "VIDEO", label: "Video" },
          ],
        },
        {
          name: "price",
          kind: "price",
          label: "Price (₹)",
          description: `Use ₹0 to give it away, or ₹${DIGITAL_PRODUCT_MIN_PAID_PRICE_PAISE / 100} or more; buyers still sign in to claim a free one. After you lower the price of a product that has been on sale for 30 days, buyers see the earlier price struck through for 30 days.`,
          required: true,
          span: 3,
        },
        {
          name: "coverImagePath",
          kind: "image",
          label: "Cover image",
          description: "Shown on the product card and page.",
          span: 6,
        },
      ],
    },
    {
      id: "files",
      title: "Files",
      description: "Buyers always download the latest version of each file.",
      icon: FileText,
      fields: [],
      slot: "files",
    },
  ],
};

export const OFFERING_MANIFESTS = {
  consultation: CONSULTATION_MANIFEST,
  mentorship: MENTORSHIP_MANIFEST,
  webinar: WEBINAR_MANIFEST,
  class: CLASS_MANIFEST,
} as const;
