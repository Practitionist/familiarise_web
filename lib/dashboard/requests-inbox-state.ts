/**
 * The Requests inbox's pure half: the row shape the read
 * (lib/data/requests-inbox.ts) emits and the client renders, the URL enums
 * for tabs / chips / sort / cursor, and the bucket + sort rules the read
 * applies server-side. Prisma-free so the client component, the RSC page and
 * a unit pin share one definition.
 */

import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import type { MentorshipEntitlement } from "@/lib/booking/entitlement";
import type {
  BookingPresentationInput,
  BookingStateKind,
} from "@/lib/dashboard/money-state";

export const INBOX_TYPES = ["consultation", "mentorship", "trial"] as const;
export type InboxType = (typeof INBOX_TYPES)[number];

export const INBOX_CHIPS = [
  "answer-today",
  "awaiting-payment",
  "next-cycle",
  "declined",
] as const;
export type InboxChip = (typeof INBOX_CHIPS)[number];

/** Which chips a tab offers; a next cycle only exists on a mentorship. */
export const CHIPS_FOR_TYPE: Record<InboxType, InboxChip[]> = {
  consultation: ["answer-today", "awaiting-payment", "declined"],
  mentorship: ["answer-today", "next-cycle", "declined"],
  trial: ["awaiting-payment"],
};

export const INBOX_SORTS = [
  "new",
  "old",
  "priority",
  "money",
  "deadline",
] as const;
export type InboxSort = (typeof INBOX_SORTS)[number];

/**
 * Sorts on the request clock page through SQL keyset cursors over every row
 * when the view reads one source. The ranked sorts order by derived fields
 * (bucket, money, the effective deadline), and a view over several sources
 * has no single SQL order, so those page an in-memory window.
 */
export const INBOX_CURSOR_SORTS = ["new", "old"] as const;
export type InboxCursorSort = (typeof INBOX_CURSOR_SORTS)[number];
export const isCursorSort = (sort: InboxSort): sort is InboxCursorSort =>
  (INBOX_CURSOR_SORTS as readonly string[]).includes(sort);

/** How many rows a ranked sort holds: "Showing the 200 most urgent". */
export const INBOX_RANKED_WINDOW = 200;

export type InboxRowKind =
  "consultation" | "mentorship" | "trial" | "next-cycle";

/**
 * Where a row sits inside its tab. "Answer today" is under 24 h (or overdue)
 * or has no clock at all (a trial request never expires on its own, so it is
 * always due); "This week" is under 7 d; "Later" is the rest of the rows this
 * expert must answer (a mentorship hold runs 30 d); "Waiting on the client"
 * is every row whose clock is the other party's.
 */
export const INBOX_BUCKETS = [
  "answer-today",
  "this-week",
  "later",
  "waiting-on-them",
] as const;
export type InboxBucket = (typeof INBOX_BUCKETS)[number];

/** A Date on the RSC seed, an ISO string after a JSON refetch. */
export type Stamp = Date | string;

export interface InboxSlot {
  startsAt: Stamp;
  endsAt: Stamp;
  isTentative: boolean;
  /** RESCHEDULED means startsAt is the time being moved AWAY from, not a request. */
  completionStatus: string | null;
}

/** The 30-minute atoms the tentative rows hold, the unit `requiredSlots` counts in. */
export function tentativeAtomsOf(slots: readonly InboxSlot[]): number {
  return slots
    .filter((s) => s.isTentative)
    .reduce(
      (n, s) =>
        n +
        Math.max(
          1,
          Math.ceil(
            (new Date(s.endsAt).getTime() - new Date(s.startsAt).getTime()) /
              1_800_000,
          ),
        ),
      0,
    );
}

export interface InboxProposal {
  id: string;
  status: string;
  reason: string | null;
  expiresAt: Stamp;
  initiatorRole: string;
  preferredTimeOfDay: string | null;
  preferredDays: string | null;
  proposedTimes: { startsAt: Stamp; endsAt: Stamp }[];
}

export interface InboxRowInput {
  /** The request row's own id (Consultation / Mentorship / Trial). */
  id: string;
  kind: InboxRowKind;
  appointmentId: string | null;
  /** The server-validated manual reminder window; links and email stay server-side. */
  reminderExpiresAt: Stamp | null;
  planTitle: string;
  requester: { name: string; image: string | null };
  requestedAt: Stamp;
  deadline: Stamp | null;
  bucket: InboxBucket;
  /** Plan price; null for a free trial. */
  amountPaise: number | null;
  currency: string;
  /** Built through lifecycleOf / planOf — never by hand. */
  presentation: BookingPresentationInput;
  names: { payer: string; expert: string };
  hrefs: { detail: string | null; allocate: string | null };
  requestNotes: string | null;
  bookingSource: "DIRECT_CHECKOUT" | "REQUEST_SUBMITTED" | null;
  /** Every non-tombstoned occurrence on the wrapper (RESCHEDULED rows included). */
  slots: InboxSlot[];
  /** 30-minute atoms one approval must place; null when the plan cannot say. */
  requiredSlots: number | null;
  /** Tentative rows, the unit the allocate route's stale-tab check compares. */
  tentativeSlotCount: number;
  rescheduledSlotCount: number;
  /** The live reschedule proposal, if the learner named times. */
  proposal: InboxProposal | null;
  schedulingPeriod: { start: Stamp; end: Stamp } | null;
  schedulingTimezone: string | null;
  /** A mentorship's one counter; drives "Set times for the next N · a of b booked". */
  entitlement: MentorshipEntitlement | null;
  /** The learner's user id lets the trial picker grey out their busy times. */
  trial: { durationMinutes: number; learnerUserId: string } | null;
  /**
   * The buyer is paying for a direct checkout right now: shown so the held
   * slot makes sense, never answerable and never counted.
   */
  checkoutHold: { expiresAt: Stamp } | null;
  /** The requested time is too close or gone; it can only be re-timed or declined. */
  requestedStartPassed: boolean;
}

export interface InboxMeta {
  /** Every row this view holds (a separate count, not a scan length). */
  total: number;
  limit: number;
  /** Rows per type tab (the default cohort, no chip), for the tab labels. */
  counts: Record<InboxType, number>;
  /** "cursor": a time sort over one source, paged in SQL; otherwise a ranked window. */
  paging: "cursor" | "ranked";
  /** Cursor paging: the cursor for the next page, null on the last one. */
  nextCursor: string | null;
  /** Ranked paging: the page inside the window. Always 1 for cursor paging. */
  page: number;
  /** Ranked paging: rows the window holds (≤ INBOX_RANKED_WINDOW). */
  windowSize: number;
  /** Ranked paging: rows per bucket across the whole window, for the headers. */
  bucketTotals: Record<InboxBucket, number> | null;
}

export interface RequestsInboxPayload {
  rows: InboxRowInput[];
  meta: InboxMeta;
}

const countsSchema = z.object({
  consultation: z.number(),
  mentorship: z.number(),
  trial: z.number(),
});

const stampSchema = z.union([z.string(), z.date()]);
const records = z.array(z.record(z.string(), z.unknown()));

/** Every field Home's card and the Requests rows read, to the depth they read it. */
const inboxRowShape = z.object({
  id: z.string(),
  kind: z.enum(["consultation", "mentorship", "trial", "next-cycle"]),
  appointmentId: z.string().nullable(),
  reminderExpiresAt: stampSchema.nullable(),
  planTitle: z.string(),
  requester: z.object({ name: z.string(), image: z.string().nullable() }),
  requestedAt: stampSchema,
  deadline: stampSchema.nullable(),
  bucket: z.enum(INBOX_BUCKETS),
  amountPaise: z.number().nullable(),
  currency: z.string(),
  presentation: z.object({
    appointmentType: z.string(),
    request: z
      .object({ status: z.string().nullish(), kind: z.string() })
      .nullable(),
    occurrences: records,
    payments: records,
    refunds: records,
    disputes: records,
    childPayments: records,
    sponsorOrgName: z.string().nullable(),
    holdExpiresAt: stampSchema.nullable(),
    names: z.object({ payer: z.string(), expert: z.string() }),
  }),
  names: z.object({ payer: z.string(), expert: z.string() }),
  hrefs: z.object({
    detail: z.string().nullable(),
    allocate: z.string().nullable(),
  }),
  requestNotes: z.string().nullable(),
  bookingSource: z.enum(["DIRECT_CHECKOUT", "REQUEST_SUBMITTED"]).nullable(),
  slots: z.array(
    z.object({
      startsAt: stampSchema,
      endsAt: stampSchema,
      isTentative: z.boolean(),
      completionStatus: z.string().nullable(),
    }),
  ),
  requiredSlots: z.number().nullable(),
  tentativeSlotCount: z.number(),
  rescheduledSlotCount: z.number(),
  proposal: z
    .object({
      id: z.string(),
      status: z.string(),
      expiresAt: stampSchema,
      initiatorRole: z.string(),
      proposedTimes: z.array(
        z.object({ startsAt: stampSchema, endsAt: stampSchema }),
      ),
    })
    .nullable(),
  schedulingPeriod: z
    .object({ start: stampSchema, end: stampSchema })
    .nullable(),
  schedulingTimezone: z.string().nullable(),
  entitlement: z
    .object({
      total: z.number(),
      remaining: z.number(),
      cycle: z.object({
        nextBatch: z.number(),
        windowStart: stampSchema,
        windowEnd: stampSchema,
      }),
    })
    .nullable(),
  trial: z
    .object({ durationMinutes: z.number(), learnerUserId: z.string() })
    .nullable(),
  checkoutHold: z.object({ expiresAt: stampSchema }).nullable(),
  requestedStartPassed: z.boolean(),
});

// Checked against the shape, kept as sent: the nested presentation facts pass through whole.
const inboxRowSchema = z.custom<InboxRowInput>(
  (v) => inboxRowShape.safeParse(v).success,
);

const requestsInboxPayloadSchema = z.object({
  rows: z.array(inboxRowSchema),
  meta: z.object({
    total: z.number(),
    limit: z.number(),
    counts: countsSchema,
    paging: z.enum(["cursor", "ranked"]),
    nextCursor: z.string().nullable(),
    page: z.number(),
    windowSize: z.number(),
    bucketTotals: z
      .object({
        "answer-today": z.number(),
        "this-week": z.number(),
        later: z.number(),
        "waiting-on-them": z.number(),
      })
      .nullable(),
  }),
});

/** The HTTP twin's 200 body; a malformed one fails the query (and its Retry) instead of the render. */
export function parseRequestsInboxPayload(body: unknown): RequestsInboxPayload {
  const parsed = requestsInboxPayloadSchema.safeParse(body);
  if (!parsed.success) throw new Error("Requests could not be read.");
  return parsed.data;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const toStampDate = (v: Stamp): Date =>
  v instanceof Date ? v : new Date(v);

/**
 * Bucketed by who acts next. A request to answer (REQUESTED) or sessions to
 * schedule (a paid plan's cycle 1, or its open week) is the expert's, banded
 * by how much of its clock is left; a pay link or a checkout in progress is the
 * client's.
 */
export function inboxBucketOf(
  row: {
    kind: InboxRowKind;
    deadline: Stamp | null;
    checkoutHold?: InboxRowInput["checkoutHold"];
    requestedStartPassed?: boolean;
  },
  state: BookingStateKind,
  now: Date = new Date(),
  /** The expert must schedule sessions next (a paid plan's week, cycle 1 included). */
  schedulesNext = false,
): InboxBucket {
  if (row.checkoutHold) return "waiting-on-them";
  if (schedulesNext) {
    // A plan week with no clock of its own is still this week's work.
    if (row.deadline === null) return "this-week";
  } else if (row.kind === "next-cycle" || state !== "REQUESTED") {
    return "waiting-on-them";
  }
  if (row.requestedStartPassed || row.deadline === null) return "answer-today";
  const left = toStampDate(row.deadline).getTime() - now.getTime();
  if (left < DAY_MS) return "answer-today";
  if (left < 7 * DAY_MS) return "this-week";
  return "later";
}

type NextRequestRow = Pick<InboxRowInput, "id" | "bucket" | "hrefs">;

/**
 * The grid of the first row, in the list's own order, that the expert must
 * still answer and that is not the one on screen. Null when nothing else
 * awaits them.
 */
export function firstRequestHref(
  rows: readonly NextRequestRow[],
  currentId: string,
): string | null {
  const next = rows.find(
    (row) =>
      row.id !== currentId &&
      row.bucket !== "waiting-on-them" &&
      row.hrefs.allocate !== null,
  );
  return next?.hrefs.allocate ?? null;
}

/**
 * Where "Next request" goes within one tab: the first such row after the one
 * on screen, so following the link visits every request once.
 */
export function nextRequestHref(
  rows: readonly NextRequestRow[],
  currentId: string,
): string | null {
  const at = rows.findIndex((row) => row.id === currentId);
  return firstRequestHref(rows.slice(at + 1), currentId);
}

/** Every cached read of the expert's open requests: the list and its badge, Home, and the demand banner. */
export function invalidateRequestReads(
  queryClient: Pick<QueryClient, "invalidateQueries">,
  expertProfileId: string,
): void {
  for (const key of ["requests-inbox", "expert-dashboard", "expert-demand"]) {
    void queryClient.invalidateQueries({ queryKey: [key, expertProfileId] });
  }
}

const BUCKET_RANK: Record<InboxBucket, number> = {
  "answer-today": 0,
  "this-week": 1,
  later: 2,
  "waiting-on-them": 3,
};

const deadlineMs = (row: InboxRowInput): number =>
  row.deadline === null
    ? Number.POSITIVE_INFINITY
    : toStampDate(row.deadline).getTime();
const requestedMs = (row: InboxRowInput): number =>
  toStampDate(row.requestedAt).getTime();
const amount = (row: InboxRowInput): number =>
  row.amountPaise ?? Number.NEGATIVE_INFINITY;

/** Stable: ties fall back to the request clock, then the id. */
export function sortInboxRows(
  rows: InboxRowInput[],
  sort: InboxSort,
): InboxRowInput[] {
  const tie = (a: InboxRowInput, b: InboxRowInput) =>
    requestedMs(b) - requestedMs(a) || a.id.localeCompare(b.id);
  const by: Record<InboxSort, (a: InboxRowInput, b: InboxRowInput) => number> =
    {
      new: (a, b) =>
        requestedMs(b) - requestedMs(a) || a.id.localeCompare(b.id),
      old: (a, b) =>
        requestedMs(a) - requestedMs(b) || a.id.localeCompare(b.id),
      deadline: (a, b) => deadlineMs(a) - deadlineMs(b) || tie(a, b),
      money: (a, b) => amount(b) - amount(a) || tie(a, b),
      priority: (a, b) =>
        BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket] ||
        amount(b) - amount(a) ||
        deadlineMs(a) - deadlineMs(b) ||
        tie(a, b),
    };
  return [...rows].sort(by[sort]);
}

export function isInboxType(v: string | null | undefined): v is InboxType {
  return INBOX_TYPES.includes(v as InboxType);
}
export function isInboxChip(v: string | null | undefined): v is InboxChip {
  return INBOX_CHIPS.includes(v as InboxChip);
}
export function isInboxSort(v: string | null | undefined): v is InboxSort {
  return INBOX_SORTS.includes(v as InboxSort);
}

export const INBOX_DEFAULT_TYPE: InboxType = "consultation";

/** The tabs a request to answer is listed on; a trial never waits on the expert. */
export type AnswerTab = Exclude<InboxType, "trial">;

/**
 * The tab a link without `type` opens (Home's Review, the sidebar badge): the
 * first holding a request to answer, else the first with rows, else the default.
 */
export function landingInboxType(
  toAnswer: Record<AnswerTab, number>,
  tabCounts?: Record<InboxType, number>,
): InboxType {
  const answering = INBOX_TYPES.find(
    (type) => type !== "trial" && toAnswer[type] > 0,
  );
  if (answering) return answering;
  if (!tabCounts || tabCounts[INBOX_DEFAULT_TYPE] > 0) {
    return INBOX_DEFAULT_TYPE;
  }
  return INBOX_TYPES.find((type) => tabCounts[type] > 0) ?? INBOX_DEFAULT_TYPE;
}

/**
 * A row `countRequestsToAnswer` counts: a PENDING request or unplaced paid
 * plan, or a move to answer; not a checkout still being paid and not the
 * expert's own move with times.
 */
export function isRequestToAnswer(row: {
  kind: InboxRowKind;
  presentation: { request: { status?: string | null } | null };
  checkoutHold?: InboxRowInput["checkoutHold"];
  proposal: {
    status: string;
    initiatorRole: string;
    proposedTimes: readonly unknown[];
  } | null;
}): boolean {
  const own = row.proposal;
  const ownMoveWithTimes =
    own?.status === "PENDING_REVIEW" &&
    own.initiatorRole === "EXPERT" &&
    own.proposedTimes.length > 0;
  return (
    (row.kind === "consultation" || row.kind === "mentorship") &&
    // A booking keeps its status while someone asks to move it.
    (row.presentation.request?.status === "PENDING" ||
      own?.status === "PENDING_REVIEW") &&
    !row.checkoutHold &&
    !ownMoveWithTimes
  );
}
export const INBOX_DEFAULT_SORT: InboxSort = "priority";
export const INBOX_DEFAULT_LIMIT = 20;

export interface InboxQueryArgs {
  expertProfileId: string;
  /** "personal" or an organisation id, as the URL carries it. */
  scope: string;
  type: InboxType;
  chip: InboxChip | null;
  sort: InboxSort;
  page: number;
  /** Cursor sorts: the last row of the previous page; null on the first. */
  after: string | null;
  /** A deep-linked request: ranked sorts open the page that holds it. */
  focus: string | null;
}

/** A keyset position: the request clock, then the id as the tiebreaker. */
export interface InboxCursor {
  requestedAt: Date;
  id: string;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CURSOR_PATTERN = /^(\d{1,15})\.([A-Za-z0-9_-]{1,64})$/;

/** `<epoch ms>.<id>`: opaque to the user, safe in a URL. */
export function encodeInboxCursor(row: {
  requestedAt: Stamp;
  id: string;
}): string {
  return `${toStampDate(row.requestedAt).getTime()}.${row.id}`;
}

/** Null for anything that is not a cursor this module wrote. */
export function decodeInboxCursor(
  raw: string | null | undefined,
): InboxCursor | null {
  const match = raw ? CURSOR_PATTERN.exec(raw) : null;
  if (!match) return null;
  return { requestedAt: new Date(Number(match[1])), id: match[2] };
}

/** The RSC seed and the client `useQuery` MUST build this identically. */
export function inboxQueryKey(args: InboxQueryArgs) {
  return [
    "requests-inbox",
    args.expertProfileId,
    args.scope,
    args.type,
    args.chip,
    args.sort,
    args.page,
    args.after,
    args.focus,
  ] as const;
}

/** The HTTP twin's query string for the same arguments. */
export function inboxQueryString(args: InboxQueryArgs): string {
  const params = new URLSearchParams({
    expertProfileId: args.expertProfileId,
    orgScope: args.scope,
    type: args.type,
    sort: args.sort,
    page: String(args.page),
    limit: String(INBOX_DEFAULT_LIMIT),
  });
  if (args.chip) params.set("chip", args.chip);
  if (args.after) params.set("after", args.after);
  if (args.focus) params.set("focus", args.focus);
  return params.toString();
}

/** URL → inbox state; anything unknown falls to the default (`fallbackType` for the tab). */
export function readInboxParams(
  get: (key: string) => string | null,
  fallbackType: InboxType = INBOX_DEFAULT_TYPE,
): Pick<InboxQueryArgs, "type" | "chip" | "sort" | "page" | "after" | "focus"> {
  const type = get("type");
  const chip = get("chip");
  const sort = get("sort");
  const page = Number.parseInt(get("page") ?? "1", 10);
  const after = get("after");
  const focus = get("focus");
  const safeType = isInboxType(type) ? type : fallbackType;
  const safeSort = isInboxSort(sort) ? sort : INBOX_DEFAULT_SORT;
  // A chip the tab does not offer is dropped, never sent.
  return {
    type: safeType,
    chip:
      isInboxChip(chip) && CHIPS_FOR_TYPE[safeType].includes(chip)
        ? chip
        : null,
    sort: safeSort,
    page: Number.isFinite(page) && page >= 1 ? page : 1,
    // A cursor only means something to a cursor sort.
    after: isCursorSort(safeSort) && decodeInboxCursor(after) ? after : null,
    focus: focus && ID_PATTERN.test(focus) ? focus : null,
  };
}

export interface InboxParamsPatch {
  type?: InboxType;
  chip?: InboxChip | null;
  sort?: InboxSort;
  page?: number;
  after?: string | null;
}

/**
 * The next search string after a tab / chip / sort / page / cursor change. A
 * type change clears the chip; any change resets the page and the cursor
 * unless it sets them; page 1, a cleared chip and the first cursor page are
 * absent, not "null". `focus` is dropped; other keys pass through.
 * `shownType` is the tab on screen when the URL names none: it is written with
 * the first change, so a reload with other counts keeps the same view.
 */
export function nextInboxSearch(
  current: string,
  patch: InboxParamsPatch,
  shownType?: InboxType,
): string {
  const next = new URLSearchParams(current);
  if (shownType && !isInboxType(next.get("type"))) {
    next.set("type", shownType);
  }
  // A deep-linked row is highlighted once; any tab/chip/sort/page change ends it.
  next.delete("focus");
  const apply = (key: string, value: string | null) => {
    if (value === null) next.delete(key);
    else next.set(key, value);
  };
  apply("page", null);
  apply("after", null);
  if (patch.type !== undefined) {
    apply("type", patch.type);
    apply("chip", null);
  }
  if (patch.chip !== undefined) apply("chip", patch.chip);
  if (patch.sort !== undefined) apply("sort", patch.sort);
  if (patch.page !== undefined) {
    apply("page", patch.page <= 1 ? null : String(patch.page));
  }
  if (patch.after !== undefined) apply("after", patch.after);
  return next.toString();
}
