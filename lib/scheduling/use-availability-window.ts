"use client";

import {
  keepPreviousData,
  useQuery,
  type QueryClient,
} from "@tanstack/react-query";
import { useRef, useState, type MutableRefObject } from "react";
import type { TIntervalTiming } from "@/types/slots";
import { createGridPollInterval } from "@/lib/scheduling/availabilityPolling";
import { calendarDateKey, dayRangeBounds } from "@/lib/time/grid-zone";
import { byCodeUnit } from "@/lib/scheduling/code-unit-order";
import type { GridLead } from "@/lib/scheduling/allocationService";
import { gridQuotaSchema, type GridQuota } from "@/lib/scheduling/grid-quota";
import {
  proposedByAtom,
  proposedTimesOf,
  type ProposedTime,
} from "@/lib/scheduling/proposed-times";

/**
 * One day of the availability-with-allocation grid answer.
 *
 * The endpoint keys days `yyyy-MM-dd` in the requested timezone and returns
 * the slot timings plus the allocation overlay the pricing panel needs.
 */
export type AvailabilityDaySlots = (TIntervalTiming & {
  isAllocated: boolean;
  bookingStatus: "available" | "partially-booked" | "fully-booked";
  /** Starts later than a 1:1 booking may be placed. */
  beyondHorizon?: boolean;
  /** An accepted co-host has not published it. */
  outsideCoHostHours?: boolean;
  /** The signed-in viewer's own session covers it. */
  viewerBusy?: boolean;
  /** Time the host has not published, sent only to say a co-host has closed it. */
  hostClosed?: boolean;
  /** "Proposed to Charlotte": the expert offered it for a move and waits for the answer. */
  proposed?: string;
})[];

export type AvailabilityWindowData = Record<string, AvailabilityDaySlots>;

/** One grid answer: the cells by day and the overlays the pickers read. */
interface AvailabilityAnswer {
  data: AvailabilityWindowData;
  /** The plan's weekly/day limit, when a mentorship was named. */
  quota: GridQuota | null;
  /** The lead time the server applied to these cells. */
  leadMs: number | null;
  /** The times the expert has proposed for a move, when asked for and allowed. */
  proposals: readonly ProposedTime[];
}

/** Each cell a proposed time covers, with what it says. */
function withProposals(
  data: AvailabilityWindowData,
  proposals: readonly ProposedTime[],
): AvailabilityWindowData {
  if (proposals.length === 0) return data;
  const labels = proposedByAtom(proposals);
  return Object.fromEntries(
    Object.entries(data).map(([day, cells]) => [
      day,
      cells.map((cell) => {
        const proposed = labels.get(Date.parse(cell.startsAt));
        return proposed === undefined ? cell : { ...cell, proposed };
      }),
    ]),
  );
}

const cellsOf = (answer: AvailabilityAnswer): AvailabilityWindowData =>
  answer.data;
const PROPOSALS_QUERY = "&proposals=1";
const wholeAnswer = (answer: AvailabilityAnswer): AvailabilityAnswer => answer;

/** The copy every reader shows when the grid cannot be read; detail goes to the console. */
export const AVAILABILITY_READ_FAILED_MESSAGE =
  "We couldn't load the available times. Check your connection and try again.";

/** A failed grid read. `message` is user copy; the server's own text stays in `detail`. */
class AvailabilityReadError extends Error {
  readonly status: number;
  readonly detail: unknown;
  constructor(status: number, detail: unknown) {
    super(AVAILABILITY_READ_FAILED_MESSAGE);
    this.name = "AvailabilityReadError";
    this.status = status;
    this.detail = detail;
  }
}

interface EtagCacheEntry {
  key: string;
  etag: string;
  answer: AvailabilityAnswer;
}

async function fetchWindow(
  expertId: string,
  startUtc: Date,
  endUtc: Date,
  timezone: string,
  noStore: boolean,
  learnerUserId?: string,
  etagCacheRef?: MutableRefObject<EtagCacheEntry | null>,
  mentorshipId?: string,
  releasing?: string,
  eventQuery = "",
  leadQuery = "",
): Promise<AvailabilityAnswer> {
  const learnerParam = learnerUserId
    ? `&learnerUserId=${encodeURIComponent(learnerUserId)}`
    : "";
  const mentorshipParam = mentorshipId
    ? `&mentorshipId=${encodeURIComponent(mentorshipId)}${releasing ? `&releasing=${encodeURIComponent(releasing)}` : ""}`
    : "";
  const url = `/api/scheduling/availability-with-allocation/${expertId}?startDateInUtc=${startUtc.toISOString()}&endDateInUtc=${endUtc.toISOString()}&timezone=${encodeURIComponent(timezone)}${learnerParam}${mentorshipParam}${eventQuery}${leadQuery}`;

  const cachedEntry =
    !noStore && etagCacheRef?.current?.key === url
      ? etagCacheRef.current
      : null;

  let init: RequestInit;
  if (noStore) {
    init = { credentials: "include", cache: "no-store" };
  } else if (cachedEntry?.etag) {
    init = {
      credentials: "include",
      headers: {
        "If-None-Match": cachedEntry.etag,
        "X-Availability-If-None-Match": cachedEntry.etag,
      },
    };
  } else {
    init = { credentials: "include" };
  }

  let response = await fetch(url, init);
  // An operator may not read the learner's calendar: fall back to the expert's alone.
  if (response.status === 403 && learnerUserId) {
    return fetchWindow(
      expertId,
      startUtc,
      endUtc,
      timezone,
      noStore,
      undefined,
      etagCacheRef,
      mentorshipId,
      releasing,
      eventQuery,
      leadQuery,
    );
  }
  if (response.status === 304) {
    if (cachedEntry) {
      return cachedEntry.answer;
    }
    response = await fetch(url, {
      credentials: "include",
      cache: "no-store",
    });
  }
  if (!response.ok) {
    const detail: unknown = await response.json().catch(() => null);
    console.warn("Availability read failed", response.status, detail);
    throw new AvailabilityReadError(response.status, detail);
  }
  const body = await response.json();
  const quota = gridQuotaSchema.safeParse(body.quota);
  const proposals = proposedTimesOf(body.proposals);
  const answer: AvailabilityAnswer = {
    data: withProposals((body.data ?? {}) as AvailabilityWindowData, proposals),
    proposals,
    quota: quota.success ? quota.data : null,
    leadMs: typeof body.leadMs === "number" ? body.leadMs : null,
  };
  const responseEtag =
    response.headers?.get?.("ETag") ?? response.headers?.get?.("etag") ?? null;
  if (responseEtag && etagCacheRef) {
    etagCacheRef.current = { key: url, etag: responseEtag, answer };
  }
  return answer;
}

/**
 * Freshness is UX only: checkout's atomic recheck under the slot lock is what keeps a taken time
 * from being sold. Polls only while the tab is visible; 304s keep the cached answer.
 */
function useGridPollOptions() {
  const [interval] = useState(createGridPollInterval);
  return {
    refetchInterval: (query: { state: Parameters<typeof interval>[0] }) =>
      interval(query.state),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  };
}

/** Marks every grid read for this expert stale, so mounted readers refetch now. */
export function invalidateAvailability(
  queryClient: QueryClient,
  expertId: string | undefined,
): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ["availability", expertId] }),
    queryClient.invalidateQueries({
      queryKey: ["availability-month", expertId],
    }),
  ]).then(() => undefined);
}

/** The event a host is placing: co-hosts fold in; a move or a new plan frees its own sessions. */
export interface AvailabilityEvent {
  classId?: string;
  webinarId?: string;
  moving?: boolean;
  /** The save replaces a class's saved sessions, so they read as free; the lead time is unchanged. */
  replanning?: boolean;
}

/** The event's part of a grid read, asking also for co-hosts' closed time beyond the host's hours. */
function eventQueryOf(event: AvailabilityEvent | undefined): string {
  const moving = event?.moving ? "&purpose=reschedule" : "";
  if (event?.classId) {
    const replanning = !event.moving && event.replanning ? "&replan=1" : "";
    return `&classId=${encodeURIComponent(event.classId)}${moving}${replanning}&coHostClosed=1`;
  }
  if (event?.webinarId) {
    return `&webinarId=${encodeURIComponent(event.webinarId)}${moving}&coHostClosed=1`;
  }
  return "";
}

/** The writer's lead time as the route reads it; a plain booking is the route's default. */
function leadQueryOf(lead: GridLead | undefined): string {
  if (!lead || lead.purpose === "book") return "";
  return `&purpose=${lead.purpose}${lead.unpaid ? "&unpaid=1" : ""}`;
}

export function availabilityQueryKey(
  expertId: string,
  startUtc: Date,
  endUtc: Date,
  timezone: string,
  learnerUserId?: string,
  mentorshipId?: string,
  releasing?: string,
  eventQuery?: string,
  leadQuery?: string,
) {
  const base = learnerUserId
    ? [
        "availability",
        expertId,
        startUtc.toISOString(),
        endUtc.toISOString(),
        timezone,
        learnerUserId,
      ]
    : [
        "availability",
        expertId,
        startUtc.toISOString(),
        endUtc.toISOString(),
        timezone,
      ];
  // The plan-limit overlay and the event change the answer, so they key it too.
  const keyed = mentorshipId
    ? [...base, `subscription:${mentorshipId}`, `releasing:${releasing ?? ""}`]
    : base;
  const withEvent = eventQuery ? [...keyed, `event:${eventQuery}`] : keyed;
  return leadQuery ? [...withEvent, `lead:${leadQuery}`] : withEvent;
}

/**
 * Shared availability-with-allocation reader: the expert page, its booking
 * dialog and the learner's mobile day list. `timezone` is the display
 * zone the days are keyed in; `learnerUserId` scopes the overlay to the
 * buyer (their own holds, their plan limits).
 *
 * The pricing panel (1-day slice) and the overview panel (7-day week) used to
 * fetch the same endpoint independently on every mount — two overlapping
 * allocation computes per visit, plus a third when the overview fired with the
 * `"UTC"` fallback before browser-timezone detection landed. One query key
 * per (expert, window, timezone) means overlapping readers share a single
 * in-flight request, and date clicks inside an already-loaded week cost zero
 * requests (`staleTime` 30s mirrors the endpoint's `private, max-age=30`).
 *
 * `bypassRef` preserves the #1591 conflict flow: set it to `true` to force
 * the next fetch past the browser cache once (back/forward restore after a
 * checkout 409), then it resets itself.
 */
export function useAvailabilityWindow(args: AvailabilityWindowArgs) {
  return useWindowQuery(args, cellsOf);
}

/** The same read with its overlays: the plan's limit and the server's lead time. */
export function useAvailabilityAnswer(args: AvailabilityWindowArgs) {
  return useWindowQuery(args, wholeAnswer);
}

interface AvailabilityWindowArgs {
  expertId: string | undefined;
  startUtc: Date | null;
  endUtc: Date | null;
  timezone: string | null;
  learnerUserId?: string;
  /** Adds the plan's weekly/day limit overlay (`limitReached` cells). */
  mentorshipId?: string;
  /** Sessions a reschedule is moving; the overlay counts them as free. */
  releasingIds?: readonly string[];
  /** The event being placed or moved. */
  event?: AvailabilityEvent;
  /** The writer the picks go to; its lead time decides "too soon". A moving event names its own. */
  lead?: GridLead;
  /** Also read the times this expert has proposed for a move. */
  proposals?: boolean;
  enabled?: boolean;
  bypassRef?: MutableRefObject<boolean>;
  /** Keep showing the last answer while a new window loads (no skeleton swap). */
  keepPrevious?: boolean;
}

function useWindowQuery<T>(
  {
    expertId,
    startUtc,
    endUtc,
    timezone,
    learnerUserId,
    mentorshipId,
    releasingIds,
    event,
    lead,
    proposals = false,
    enabled = true,
    bypassRef,
    keepPrevious = false,
  }: AvailabilityWindowArgs,
  select: (answer: AvailabilityAnswer) => T,
) {
  const etagCacheRef = useRef<EtagCacheEntry | null>(null);
  const pollOptions = useGridPollOptions();
  const releasing = releasingIds?.length
    ? [...releasingIds].sort(byCodeUnit).join(",")
    : undefined;
  const eventQuery = eventQueryOf(event);
  const leadQuery = `${event?.moving ? "" : leadQueryOf(lead)}${proposals ? PROPOSALS_QUERY : ""}`;
  const ready = enabled && !!expertId && !!startUtc && !!endUtc && !!timezone;
  return useQuery({
    queryKey:
      ready && expertId && startUtc && endUtc && timezone
        ? availabilityQueryKey(
            expertId,
            startUtc,
            endUtc,
            timezone,
            learnerUserId,
            mentorshipId,
            releasing,
            eventQuery,
            leadQuery,
          )
        : ["availability", "disabled"],
    queryFn: () => {
      const noStore = bypassRef?.current ?? false;
      if (bypassRef) bypassRef.current = false;
      return fetchWindow(
        expertId as string,
        startUtc as Date,
        endUtc as Date,
        timezone as string,
        noStore,
        learnerUserId,
        etagCacheRef,
        mentorshipId,
        releasing,
        eventQuery,
        leadQuery,
      );
    },
    select,
    enabled: ready,
    placeholderData: keepPrevious ? keepPreviousData : undefined,
    // The grid answer is `private, max-age=30`: re-reading sooner than that
    // can only return the same bytes, so don't. One retry: the endpoint runs
    // the allocation compute, and a cold-start 500 followed by a warm retry
    // is the normal shape on this host.
    staleTime: 30_000,
    retry: 1,
    ...pollOptions,
  });
}

/** `yyyy-MM` of a calendar month (its local fields) — the month query's key part. */
export function monthKeyOf(monthStart: Date): string {
  return calendarDateKey(monthStart).slice(0, 7);
}

/** The first to last instant of the calendar month `monthStart` names, read in `timezone`. */
/** The month read runs this far into the next day, so a session starting on the last evening can cross midnight; it stays inside the route's 32-day cap. */
const MONTH_READ_TAIL_MS = 12 * 60 * 60 * 1000;

export function monthBounds(
  monthStart: Date,
  timezone: string,
): { start: Date; end: Date } {
  const year = monthStart.getFullYear();
  const month = monthStart.getMonth();
  return dayRangeBounds(
    new Date(year, month, 1, 12),
    new Date(year, month + 1, 0, 12),
    timezone,
  );
}

/**
 * One read for the whole visible month (#1785 L-4), so the calendar can ring
 * the days that really have a bookable time rather than the days that merely
 * have hours published — the Cal.com trap (calcom/cal.diy#2329) was a day
 * marked available when every slot on it was taken. The route's window cap
 * is 32 days, which fits any month in one call. `staleTime` 60 s: the month
 * marks may lag the day list by half a minute; the day list stays the truth
 * the checkout re-validates anyway. `monthStart` is a calendar date; the
 * window is that month's first to last day in `timezone`, so the 1st and the
 * last day keep every one of their atoms whatever the device's own zone.
 */
export function useAvailabilityMonth({
  expertId,
  monthStart,
  timezone,
  learnerUserId,
  overOwnSeats = false,
  event,
  lead,
  proposals = false,
  bypassRef,
  enabled = true,
}: {
  expertId: string | undefined;
  monthStart: Date;
  timezone: string | null;
  learnerUserId?: string;
  /** Offer times the buyer holds only a class or webinar seat at: this door asks them before it books. */
  overOwnSeats?: boolean;
  /** The event being placed or moved. */
  event?: AvailabilityEvent;
  /** The writer the pick goes to, when the route's default (a plain booking) is wrong for it. */
  lead?: GridLead;
  /** Also read the times this expert has proposed for a move. */
  proposals?: boolean;
  /** Set to true to send the next read past the browser cache once. */
  bypassRef?: MutableRefObject<boolean>;
  enabled?: boolean;
}) {
  const etagCacheRef = useRef<EtagCacheEntry | null>(null);
  const pollOptions = useGridPollOptions();
  const ready = enabled && !!expertId && !!timezone;
  const monthKey = monthKeyOf(monthStart);
  const eventQuery = eventQueryOf(event);
  const baseKey = learnerUserId
    ? ["availability-month", expertId, monthKey, timezone, learnerUserId]
    : ["availability-month", expertId, monthKey, timezone];
  const seatsQuery = learnerUserId && overOwnSeats ? "&overOwnSeats=1" : "";
  const leadQuery = `${event?.moving ? "" : leadQueryOf(lead)}${seatsQuery}${proposals ? PROPOSALS_QUERY : ""}`;
  const eventKey = eventQuery ? [...baseKey, `event:${eventQuery}`] : baseKey;
  const queryKey = leadQuery ? [...eventKey, `lead:${leadQuery}`] : eventKey;
  const activeQueryKey = ready ? queryKey : ["availability-month", "disabled"];
  return useQuery({
    queryKey: activeQueryKey,
    queryFn: () => {
      const zone = timezone as string;
      const { start, end } = monthBounds(monthStart, zone);
      const noStore = bypassRef?.current ?? false;
      if (bypassRef) bypassRef.current = false;
      return fetchWindow(
        expertId as string,
        start,
        new Date(end.getTime() + MONTH_READ_TAIL_MS),
        zone,
        noStore,
        learnerUserId,
        etagCacheRef,
        undefined,
        undefined,
        eventQuery,
        leadQuery,
      );
    },
    select: cellsOf,
    enabled: ready,
    staleTime: 60_000,
    retry: 1,
    ...pollOptions,
  });
}
