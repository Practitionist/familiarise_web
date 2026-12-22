import type { Prisma, SupportIssueType } from "@prisma/client";
import type { SupportThreadCategory } from "@/schemas/enums";

/**
 * One topic vocabulary across tickets and conversations. A ticket
 * carries a free `category` (escalations copy the thread's category into it)
 * and an `issueType`; a conversation carries a SupportThreadCategory. The
 * inbox filter, the category chip, the suggested articles and the saved
 * replies all read the topic, so the three taxonomies meet in one place.
 */

export const CASE_TOPICS = [
  "payments",
  "cancellation",
  "scheduling",
  "session",
  "removal",
  "privacy",
  "technical",
  "recordings",
  "documents",
  "account",
  "organisation",
  "general",
  "other",
] as const;
export type CaseTopic = (typeof CASE_TOPICS)[number];

export const CASE_TOPIC_LABEL: Record<CaseTopic, string> = {
  payments: "Payments",
  cancellation: "Cancellation",
  scheduling: "Scheduling",
  session: "Session",
  removal: "Conduct removal",
  privacy: "Privacy complaint",
  technical: "Technical",
  recordings: "Recordings",
  documents: "Documents",
  account: "Account",
  organisation: "Organisation",
  general: "General inquiry",
  other: "Other",
};

/** The case category a host's conduct removal opens for the removed attendee. */
export const CONDUCT_REMOVAL_CATEGORY = "CONDUCT_REMOVAL";

/** The case category a signed-in person's privacy complaint (Settings › Account) files under. */
export const PRIVACY_COMPLAINT_CATEGORY = "PRIVACY_COMPLAINT";

/** Categories that own a topic whatever their issue type. */
const CATEGORY_TOPIC = new Map<string, CaseTopic>([
  [CONDUCT_REMOVAL_CATEGORY, "removal"],
  [PRIVACY_COMPLAINT_CATEGORY, "privacy"],
]);
const OWNED_CATEGORIES = [...CATEGORY_TOPIC.keys()];
const ownedCategoryOf = (topic: CaseTopic) =>
  OWNED_CATEGORIES.find((category) => CATEGORY_TOPIC.get(category) === topic);

export function isCaseTopic(value: unknown): value is CaseTopic {
  return (CASE_TOPICS as readonly unknown[]).includes(value);
}

const THREAD_TOPIC: Record<SupportThreadCategory, CaseTopic> = {
  CANCEL_REFUND: "cancellation",
  RESCHEDULE: "scheduling",
  NO_SHOW: "session",
  TECHNICAL: "technical",
  DOCUMENTS: "documents",
  PAYMENT_STATUS: "payments",
  RECORDING_ACCESS: "recordings",
  QUALITY_COMPLAINT: "session",
  SPONSORSHIP_BILLING: "payments",
  ORG_ADMIN_DISPUTE: "organisation",
  SAFETY_CONCERN: "session",
  OTHER: "other",
};

const ISSUE_TOPIC: Record<SupportIssueType, CaseTopic> = {
  EXPERT_NO_SHOW: "session",
  EXPERT_LATE: "session",
  SESSION_ENDED_EARLY: "session",
  SESSION_QUALITY_POOR: "session",
  COMMUNICATION_ISSUE: "technical",
  TECHNICAL_ISSUES: "technical",
  WRONG_EXPERT: "session",
  ACCESS_ISSUE: "technical",
  TIMEZONE_CONFUSION: "scheduling",
  RESCHEDULING_HELP: "scheduling",
  PAYMENT_FAILED: "payments",
  CHARGED_TWICE: "payments",
  REFUND_REQUEST: "payments",
  BILLING_QUESTION: "payments",
  TAX_GST: "payments",
  TDS_CERTIFICATE: "payments",
  PAN_CARD_MISMATCH: "payments",
  DOCUMENT_ISSUE: "documents",
  WANT_TO_CANCEL: "cancellation",
  CANCELLATION_ISSUE: "cancellation",
  ACCOUNT_ISSUE: "account",
  GENERAL_INQUIRY: "general",
  OTHER: "other",
};

/**
 * The issue types staff may open an outbound request under. An allowlist, not
 * every issue type: the rest describe something that happened in a session and
 * are raised from the booking.
 */
export const OUTBOUND_ISSUE_TYPES = [
  "GENERAL_INQUIRY",
  "ACCOUNT_ISSUE",
  "BILLING_QUESTION",
  "REFUND_REQUEST",
  "TAX_GST",
  "TDS_CERTIFICATE",
  "PAN_CARD_MISMATCH",
  "DOCUMENT_ISSUE",
  "TECHNICAL_ISSUES",
  "OTHER",
] as const satisfies readonly SupportIssueType[];
export type OutboundIssueType = (typeof OUTBOUND_ISSUE_TYPES)[number];

export function isOutboundIssueType(value: string): value is OutboundIssueType {
  return (OUTBOUND_ISSUE_TYPES as readonly string[]).includes(value);
}

/** The outbound issue types under the inbox topic each one files as, in the topics' order. */
export function outboundIssueTypesByTopic(): {
  topic: CaseTopic;
  issueTypes: OutboundIssueType[];
}[] {
  return CASE_TOPICS.map((topic) => ({
    topic,
    issueTypes: OUTBOUND_ISSUE_TYPES.filter(
      (issueType) => ISSUE_TOPIC[issueType] === topic,
    ),
  })).filter((group) => group.issueTypes.length > 0);
}

const THREAD_CATEGORIES = Object.keys(THREAD_TOPIC) as SupportThreadCategory[];

const isThreadCategory = (v: string): v is SupportThreadCategory =>
  v in THREAD_TOPIC;

export function threadTopic(category: string | null | undefined): CaseTopic {
  return category && isThreadCategory(category)
    ? THREAD_TOPIC[category]
    : "other";
}

/** A ticket's topic: its thread category when escalated, else its issue type. */
export function ticketTopic(ticket: {
  category: string | null;
  issueType: string | null;
}): CaseTopic {
  const owned = ticket.category && CATEGORY_TOPIC.get(ticket.category);
  if (owned) return owned;
  if (ticket.category && isThreadCategory(ticket.category)) {
    return THREAD_TOPIC[ticket.category];
  }
  if (ticket.issueType && ticket.issueType in ISSUE_TOPIC) {
    return ISSUE_TOPIC[ticket.issueType as SupportIssueType];
  }
  return "other";
}

const threadCategoriesOf = (topic: CaseTopic) =>
  THREAD_CATEGORIES.filter((c) => THREAD_TOPIC[c] === topic);

const issueTypesOf = (topic: CaseTopic) =>
  (Object.keys(ISSUE_TOPIC) as SupportIssueType[]).filter(
    (t) => ISSUE_TOPIC[t] === topic,
  );

/** Match the same category and issue precedence used by ticketTopic. */
export function supportCaseTopicWhere(
  topic: CaseTopic,
): Prisma.SupportCaseWhereInput {
  const owned = ownedCategoryOf(topic);
  if (owned) return { category: owned };
  const byIssue: Prisma.SupportCaseWhereInput[] = [
    { issueType: { in: issueTypesOf(topic) } },
  ];
  if (topic === "other") byIssue.push({ issueType: null });
  return {
    OR: [
      { category: { in: threadCategoriesOf(topic) } },
      {
        AND: [
          {
            OR: [
              { category: null },
              {
                category: {
                  notIn: [...THREAD_CATEGORIES, ...OWNED_CATEGORIES],
                },
              },
            ],
          },
          { OR: byIssue },
        ],
      },
    ],
  };
}

/**
 * Where a case's booking card leads, and whether the page may read the booking's thread: a removed
 * learner holds no seat, so the booking page refuses them and their Cancelled list is where it lives now.
 */
export function caseBookingLink(
  topic: CaseTopic,
  appointmentsBase: string,
  appointmentId: string,
): { href: string; readsBooking: boolean } {
  return topic === "removal"
    ? { href: `${appointmentsBase}?tab=cancelled`, readsBooking: false }
    : { href: `${appointmentsBase}/${appointmentId}`, readsBooking: true };
}
