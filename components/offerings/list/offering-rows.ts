/**
 * #1527 §7.2 — the Offerings list's one row shape. The four offering types
 * arrive in three payloads (the planner's webinar/class instances and the two
 * 1:1 plan lists); this flattens them so the card, the filters and the search
 * read one thing.
 */

import type { ScheduledEventStatus } from "@prisma/client";

import type { RunPhase } from "@/components/dashboard/RunPhaseBadge";
import { liveOccurrencesOf } from "@/lib/appointments/occurrences";
import type { Tone } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";
import { effectiveMaxParticipants } from "@/lib/events/capacity";
import type {
  ConsultationPlanEvent,
  Event,
  PlannerClassEvent,
  PlannerWebinarEvent,
  MentorshipPlanEvent,
} from "@/types/planner-events";
import type { OfferingPlanType } from "@/lib/offerings/stats";
import { offeringStatKey } from "@/lib/offerings/stats";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export const OFFERING_TYPE_LABEL: Record<OfferingPlanType, string> = {
  consultation: "1:1",
  mentorship: "Mentorship",
  webinar: "Webinar",
  class: "Class",
};

const PUBLIC_SEGMENT: Record<OfferingPlanType, string> = {
  consultation: "consultations",
  mentorship: "mentorships",
  webinar: "webinars",
  class: "classes",
};

/** The buyer-facing detail page; the owner's preview works on drafts too (Q4). */
export const publicOfferingHref = (type: OfferingPlanType, planId: string) =>
  `/explore/programs/plans/${PUBLIC_SEGMENT[type]}/${planId}`;

export interface OfferingStatusChip {
  label: string;
  tone: Tone;
}

export interface OfferingRow {
  /** `type:planId` for plans, `type:planId:instanceId` for group events. */
  key: string;
  /** Joins the row to its offering-stats entry. */
  statKey: string | null;
  type: OfferingPlanType;
  planId: string | undefined;
  /** The Webinar/Class row a group card stands for; delete and join act on it. */
  instanceId: string | undefined;
  title: string;
  description: string;
  priceText: string;
  durationText: string;
  sessionsPerWeek: number | null;
  sessionDurationInHours: number | null;
  cadenceText: string | null;
  topicCount: number;
  moduleCount: number;
  status: OfferingStatusChip;
  isDraft: boolean;
  isArchived: boolean;
  isCollaborated: boolean;
  collaboratorRole: string | null;
  startsAt: Date | null;
  seats: { taken: number; capacity: number } | null;
  /** #1819 — a plan's batches, numbered by first session. */
  batch: { index: number; total: number } | null;
  trialEnabled: boolean;
  trialIsFree: boolean;
  /** Open appointment-waitlist rows on this event; 0 for 1:1 and mentorship plans. */
  waitingCount: number;
  event: Event;
}

const PUBLISHED: OfferingStatusChip = { label: "Published", tone: "success" };
const DRAFT: OfferingStatusChip = { label: "Draft", tone: "neutral" };
const ARCHIVED: OfferingStatusChip = { label: "Archived", tone: "neutral" };

const EVENT_STATUS: Record<ScheduledEventStatus, OfferingStatusChip> = {
  DRAFT,
  SCHEDULED: PUBLISHED,
  COMPLETED: { label: "Completed", tone: "neutral" },
  CANCELLED: { label: "Cancelled", tone: "neutral" },
};

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

function formatCadence(
  sessionsPerWeek: number | null,
  sessionDurationInHours: number | null,
): string | null {
  if (!sessionsPerWeek || sessionsPerWeek <= 0) return null;
  const perWeek = `${sessionsPerWeek}x/wk`;
  if (!sessionDurationInHours || sessionDurationInHours <= 0) return perWeek;
  return `${perWeek} · ${sessionDurationInHours}h/session`;
}

function planStatus(
  status: string | null | undefined,
  archivedAt: Date | string | null | undefined,
): OfferingStatusChip {
  if (archivedAt) return ARCHIVED;
  return status === "DRAFT" ? DRAFT : PUBLISHED;
}

function eventStatus(
  status: ScheduledEventStatus | null | undefined,
  archivedAt: Date | string | null | undefined,
): OfferingStatusChip {
  if (archivedAt) return ARCHIVED;
  return status ? EVENT_STATUS[status] : PUBLISHED;
}

function price(paise: number, currency: string | null | undefined): string {
  return formatCurrencyAmount(paise, currency ?? "INR");
}

function consultationRow(event: ConsultationPlanEvent): OfferingRow {
  const plan = event.consultationPlan;
  const planId = plan.id ?? event.id;
  const status = planStatus(plan.status, plan.archivedAt);
  return {
    key: `consultation:${planId ?? plan.title}`,
    statKey: planId ? offeringStatKey("consultation", planId) : null,
    type: "consultation",
    planId,
    instanceId: undefined,
    title: plan.title,
    description: plan.description ?? "",
    priceText: price(plan.pricePaise, SETTLEMENT_CURRENCY),
    durationText: plural(plan.durationInHours, "hour", "hours"),
    sessionsPerWeek: null,
    sessionDurationInHours: null,
    cadenceText: null,
    topicCount: plan.topics?.length ?? 0,
    moduleCount: 0,
    status,
    isDraft: status === DRAFT,
    isArchived: status === ARCHIVED,
    isCollaborated: false,
    collaboratorRole: null,
    startsAt: null,
    seats: null,
    batch: null,
    trialEnabled: false,
    trialIsFree: false,
    waitingCount: 0,
    event,
  };
}

function mentorshipRow(event: MentorshipPlanEvent): OfferingRow {
  const plan = event.mentorshipPlan;
  const planId = plan.id ?? event.id;
  const status = planStatus(plan.status, plan.archivedAt);
  const legacyCallsPerWeek = (plan as { callsPerWeek?: number }).callsPerWeek;
  const sessionsPerWeek = plan.sessionsPerWeek ?? legacyCallsPerWeek ?? null;
  const sessionDurationInHours = plan.sessionDurationInHours ?? 1;
  const trialEnabled = plan.trialEnabled ?? false;
  return {
    key: `subscription:${planId ?? plan.title}`,
    statKey: planId ? offeringStatKey("mentorship", planId) : null,
    type: "mentorship",
    planId,
    instanceId: undefined,
    title: plan.title,
    description: plan.description ?? "",
    // A weeks plan is priced for the whole plan; a months plan per month.
    priceText:
      typeof plan.durationInWeeks === "number"
        ? `${price(plan.pricePaise, SETTLEMENT_CURRENCY)} for ${plural(plan.durationInWeeks, "week", "weeks")}`
        : `${price(plan.pricePaise, SETTLEMENT_CURRENCY)}/mo`,
    durationText:
      typeof plan.durationInWeeks === "number"
        ? plural(plan.durationInWeeks, "week", "weeks")
        : plural(plan.durationInMonths, "month", "months"),
    sessionsPerWeek,
    sessionDurationInHours,
    cadenceText: formatCadence(sessionsPerWeek, sessionDurationInHours),
    topicCount: plan.topics?.length ?? 0,
    moduleCount: plan.mentorshipContents?.length ?? 0,
    status,
    isDraft: status === DRAFT,
    isArchived: status === ARCHIVED,
    isCollaborated: false,
    collaboratorRole: null,
    startsAt: null,
    seats: null,
    batch: null,
    trialEnabled,
    trialIsFree: trialEnabled && (plan.trialPricePaise ?? 0) === 0,
    waitingCount: 0,
    event,
  };
}

/** The first live session, else the webinar's first slot row. */
function webinarStart(event: PlannerWebinarEvent): Date | null {
  const occurrences = event.appointment?.occurrences ?? [];
  const live = liveOccurrencesOf(occurrences);
  const startsAt = (live[0] ?? occurrences[0])?.startsAt;
  return startsAt ? new Date(startsAt) : null;
}

function webinarRow(
  event: PlannerWebinarEvent,
  participantCounts: Record<string, number>,
): OfferingRow {
  const plan = event.webinarPlan;
  const status = eventStatus(event.status, plan.archivedAt);
  return {
    key: `webinar:${plan.id}:${event.id}`,
    statKey: plan.id ? offeringStatKey("webinar", plan.id) : null,
    type: "webinar",
    planId: plan.id,
    instanceId: event.id,
    title: plan.title,
    description: plan.description ?? "",
    priceText: price(plan.pricePaise, SETTLEMENT_CURRENCY),
    durationText: plural(plan.durationInHours, "hour", "hours"),
    sessionsPerWeek: null,
    sessionDurationInHours: null,
    cadenceText: null,
    topicCount: plan.topics?.length ?? 0,
    moduleCount: 0,
    status,
    isDraft: status === DRAFT,
    isArchived: status === ARCHIVED,
    isCollaborated: event.isCollaborated,
    collaboratorRole: event.collaboratorRole ?? null,
    startsAt: webinarStart(event),
    seats: {
      taken: participantCounts[event.id ?? ""] ?? 0,
      capacity: effectiveMaxParticipants(event, plan),
    },
    batch: null,
    trialEnabled: false,
    trialIsFree: false,
    waitingCount: event.waitingCount ?? 0,
    event,
  };
}

/**
 * #1346 — `firstSessionAt` is the unwindowed first session; the planner's
 * slot rows are cut to a day either side of now.
 */
function classStart(event: PlannerClassEvent): Date | null {
  if (event.firstSessionAt) return new Date(event.firstSessionAt);
  return event.schedulingPeriodStartsAt
    ? new Date(event.schedulingPeriodStartsAt)
    : null;
}

function classRows(
  events: PlannerClassEvent[],
  participantCounts: Record<string, number>,
): OfferingRow[] {
  // #1819 — each Class row is one batch of its plan, numbered by start.
  const byPlan = new Map<string, PlannerClassEvent[]>();
  for (const event of events) {
    const list = byPlan.get(event.classPlan.id) ?? [];
    list.push(event);
    byPlan.set(event.classPlan.id, list);
  }
  const batchOf = new Map<string, { index: number; total: number }>();
  for (const list of byPlan.values()) {
    const ordered = [...list].sort(
      (a, b) =>
        (classStart(a)?.getTime() ?? Infinity) -
        (classStart(b)?.getTime() ?? Infinity),
    );
    ordered.forEach((event, i) =>
      batchOf.set(event.id, { index: i + 1, total: ordered.length }),
    );
  }
  // A plan's batches sit together, in batch order.
  const ordered = [...byPlan.values()].flatMap((list) =>
    [...list].sort(
      (a, b) =>
        (batchOf.get(a.id)?.index ?? 0) - (batchOf.get(b.id)?.index ?? 0),
    ),
  );
  return ordered.map((event) => {
    const plan = event.classPlan;
    const status = eventStatus(event.status, plan.archivedAt);
    const batch = batchOf.get(event.id) ?? null;
    const sessionsPerWeek = plan.sessionsPerWeek ?? null;
    const sessionDurationInHours = plan.sessionDurationInHours ?? 1;
    return {
      key: `class:${plan.id}:${event.id}`,
      statKey: plan.id ? offeringStatKey("class", plan.id) : null,
      type: "class",
      planId: plan.id,
      instanceId: event.id,
      title: plan.title,
      description: plan.description ?? "",
      priceText: price(plan.pricePaise, SETTLEMENT_CURRENCY),
      durationText: plural(plan.durationInMonths, "month", "months"),
      sessionsPerWeek,
      sessionDurationInHours,
      cadenceText: formatCadence(sessionsPerWeek, sessionDurationInHours),
      topicCount: plan.topics?.length ?? 0,
      moduleCount: plan.classContents?.length ?? 0,
      status,
      isDraft: status === DRAFT,
      isArchived: status === ARCHIVED,
      isCollaborated: event.isCollaborated,
      collaboratorRole: event.collaboratorRole ?? null,
      startsAt: classStart(event),
      seats: {
        taken: participantCounts[event.id ?? ""] ?? 0,
        capacity: effectiveMaxParticipants(event, plan),
      },
      batch: batch && batch.total > 1 ? batch : null,
      trialEnabled: false,
      trialIsFree: false,
      waitingCount: event.waitingCount ?? 0,
      event,
    };
  });
}

/**
 * Where one batch of a class stands. Null unless its status says it is over, or
 * it is on sale with a placed first session: a scheduling window alone is not a
 * session.
 */
export function batchPhase(row: OfferingRow, now: Date): RunPhase | null {
  if (row.type !== "class" || !row.batch) return null;
  const event = row.event as PlannerClassEvent;
  if (event.status === "COMPLETED") return "finished";
  if (event.status !== "SCHEDULED" || !event.firstSessionAt) return null;
  const endsAt = event.schedulingPeriodEndsAt;
  if (endsAt && new Date(endsAt) <= now) return "finished";
  return new Date(event.firstSessionAt) > now ? "not_started" : "running";
}

export interface OfferingSources {
  consultationPlans: ConsultationPlanEvent[];
  mentorshipPlans: MentorshipPlanEvent[];
  webinars: PlannerWebinarEvent[];
  classes: PlannerClassEvent[];
  participantCounts: Record<string, number>;
}

export function buildOfferingRows(sources: Readonly<OfferingSources>) {
  return [
    ...sources.consultationPlans.map(consultationRow),
    ...sources.mentorshipPlans.map(mentorshipRow),
    ...sources.webinars.map((w) => webinarRow(w, sources.participantCounts)),
    ...classRows(sources.classes, sources.participantCounts),
  ];
}

/** The tab's plan kind plus the URL-held search. */
export function filterOfferingRows(
  rows: readonly OfferingRow[],
  type: string | null,
  query: string,
): OfferingRow[] {
  const q = query.trim().toLowerCase();
  return rows.filter(
    (row) =>
      (!type || row.type === type) &&
      (!q ||
        row.title.toLowerCase().includes(q) ||
        row.description.toLowerCase().includes(q)),
  );
}
