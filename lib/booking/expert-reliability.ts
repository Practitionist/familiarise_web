/**
 * Expert reliability strikes: one SystemEvent per expert-side cancel of a
 * confirmed booking, free or paid, plan session dropped inside 24 hours or
 * past the plan's free drops, or expert no-show, on the
 * `expert-reliability:` correlation (the class-series flag keeps its own
 * `class-reliability:` one). No money moves.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";

import { BOOKING_TITLE_SELECT, bookingTitleOf } from "@/lib/data/booking-title";
import prisma, { type Tx } from "@/lib/prisma";
import {
  DROP_STRIKE_CAUSES,
  EXPERT_STRIKE_CAUSES,
  EXPERT_STRIKE_WINDOW_DAYS,
  type ExpertStrikeCause,
  strikeWindowStart,
  type OwnStrikes,
} from "./expert-reliability-rules";

const PREFIX = "expert-reliability:";

export const expertReliabilityCorrelationId = (expertProfileId: string) =>
  `${PREFIX}${expertProfileId}`;

/** A platform void is the platform's miss, never the expert's: it records nothing. */
type ExpertMissCause = ExpertStrikeCause | "PLATFORM_VOID";

/** Writes the strike on the caller's transaction, so it commits with the cancel or claim. */
export async function recordExpertStrike(
  tx: Pick<Tx, "systemEvent">,
  args: {
    expertProfileId: string;
    cause: ExpertMissCause;
    appointmentId: string;
    /** The sessions the strike is for; an incident over another session of the booking does not void it. */
    occurrenceIds: string[];
    organizationId?: string | null;
  },
): Promise<boolean> {
  if (args.cause === "PLATFORM_VOID") return false;
  await tx.systemEvent.create({
    data: {
      organizationId: args.organizationId ?? null,
      category: "BOOKING",
      severity: "WARN",
      message: `Expert reliability strike: ${args.cause}`,
      context: {
        strike: args.cause,
        expertProfileId: args.expertProfileId,
        appointmentId: args.appointmentId,
        occurrenceIds: args.occurrenceIds,
      },
      correlationId: expertReliabilityCorrelationId(args.expertProfileId),
    },
  });
  return true;
}

type StrikeReader = Pick<
  Tx,
  "systemEvent" | "platformIncident" | "appointmentOccurrence"
>;

/** Strike rows read per call; an expert past this many is flagged regardless. */
const STRIKE_READ_CAP = 2_000;
const INCIDENT_LOOKBACK_MS = 7 * 86_400_000;
const strikeContextSchema = z.object({
  strike: z.string().optional(),
  appointmentId: z.string(),
  occurrenceIds: z.array(z.string()).optional(),
});
type StrikeContext = z.infer<typeof strikeContextSchema>;

const strikeContextOf = (context: Prisma.JsonValue): StrikeContext | null => {
  const parsed = strikeContextSchema.safeParse(context);
  return parsed.success ? parsed.data : null;
};

/** A strike for dropping a session is about the act, days or hours before the start: what happened at that time does not undo it. */
const isForDrop = (c: StrikeContext) =>
  DROP_STRIKE_CAUSES.some((cause) => cause === c.strike);

/**
 * The sessions inside a declared incident, among those the strikes name; a
 * strike recorded without its sessions is judged by its whole booking, and one for a drop never.
 */
async function incidentCovered(
  db: StrikeReader,
  strikes: StrikeContext[],
  since: Date,
): Promise<(context: StrikeContext) => boolean> {
  const contexts = strikes.filter((c) => !isForDrop(c));
  const occurrenceIds = [
    ...new Set(contexts.flatMap((c) => c.occurrenceIds ?? [])),
  ];
  const bookingIds = [
    ...new Set(
      contexts
        .filter((c) => !c.occurrenceIds?.length)
        .map((c) => c.appointmentId),
    ),
  ];
  if (occurrenceIds.length === 0 && bookingIds.length === 0) return () => false;
  const incidents = await db.platformIncident.findMany({
    where: { endsAt: { gt: new Date(since.getTime() - INCIDENT_LOOKBACK_MS) } },
    select: { startsAt: true, endsAt: true },
    take: 200,
  });
  if (incidents.length === 0) return () => false;
  const rows = await db.appointmentOccurrence.findMany({
    where: {
      AND: [
        {
          OR: [
            ...(occurrenceIds.length > 0
              ? [{ id: { in: occurrenceIds } }]
              : []),
            ...(bookingIds.length > 0
              ? [{ appointmentId: { in: bookingIds } }]
              : []),
          ],
        },
        {
          OR: incidents.map((w) => ({
            startsAt: { lt: w.endsAt },
            endsAt: { gt: w.startsAt },
          })),
        },
      ],
    },
    select: { id: true, appointmentId: true },
  });
  const sessions = new Set(rows.map((r) => r.id));
  const bookings = new Set(rows.map((r) => r.appointmentId));
  return (context) =>
    !isForDrop(context) &&
    (context.occurrenceIds?.length
      ? context.occurrenceIds.some((id) => sessions.has(id))
      : bookings.has(context.appointmentId));
}

/** The strikes in the window, less those on a session a declared incident voided. */
async function countableStrikes<R extends { context: Prisma.JsonValue }>(
  db: StrikeReader,
  rows: R[],
  since: Date,
): Promise<R[]> {
  const contexts = rows.flatMap((r) => strikeContextOf(r.context) ?? []);
  const covered = await incidentCovered(db, contexts, since);
  return rows.filter((r) => {
    const context = strikeContextOf(r.context);
    return !context || !covered(context);
  });
}

export async function countExpertStrikes(
  expertProfileId: string,
  since: Date,
  opts: { personalOnly?: boolean; db?: StrikeReader } = {},
): Promise<number> {
  const db = opts.db ?? prisma;
  const rows = await db.systemEvent.findMany({
    where: {
      correlationId: expertReliabilityCorrelationId(expertProfileId),
      createdAt: { gte: since },
      ...(opts.personalOnly ? { organizationId: null } : {}),
    },
    select: { context: true },
    take: STRIKE_READ_CAP,
  });
  if (rows.length === 0) return 0;
  return (await countableStrikes(db, rows, since)).length;
}

const ownStrikeCauseSchema = z.object({
  strike: z.enum(EXPERT_STRIKE_CAUSES),
});
const OWN_RECENT_LIMIT = 10;

/** The expert's own strikes in the window, newest first, less those a declared incident voided. */
export async function readOwnStrikes(
  expertProfileId: string,
  opts: { now?: Date; db?: StrikeReader } = {},
): Promise<OwnStrikes> {
  const db = opts.db ?? prisma;
  const since = strikeWindowStart(opts.now ?? new Date());
  const rows = await db.systemEvent.findMany({
    where: {
      correlationId: expertReliabilityCorrelationId(expertProfileId),
      createdAt: { gte: since },
    },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, context: true },
    take: STRIKE_READ_CAP,
  });
  const counted = await countableStrikes(db, rows, since);
  const recent = counted.slice(0, OWN_RECENT_LIMIT).flatMap((row) => {
    const parsed = ownStrikeCauseSchema.safeParse(row.context);
    return parsed.success
      ? [
          {
            at: row.createdAt,
            cause: parsed.data.strike,
            occurrenceIds: strikeContextOf(row.context)?.occurrenceIds ?? [],
          },
        ]
      : [];
  });
  const sessionOf = await strikeSessions(
    db,
    recent.flatMap((r) => r.occurrenceIds),
  );
  return {
    windowDays: EXPERT_STRIKE_WINDOW_DAYS,
    count: counted.length,
    recent: recent.map((strike) => {
      const sessions = strike.occurrenceIds
        .flatMap((id) => sessionOf.get(id) ?? [])
        .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
      return {
        at: strike.at.toISOString(),
        cause: strike.cause,
        planTitle: sessions[0]?.planTitle ?? null,
        sessionAt: sessions[0]?.startsAt.toISOString() ?? null,
      };
    }),
  };
}

/** The sessions the listed strikes name, with their plan's title, in one joined read. */
async function strikeSessions(
  db: Pick<Tx, "appointmentOccurrence">,
  occurrenceIds: string[],
): Promise<Map<string, { startsAt: Date; planTitle: string }>> {
  if (occurrenceIds.length === 0) return new Map();
  const rows = await db.appointmentOccurrence.findMany({
    where: { id: { in: [...new Set(occurrenceIds)] } },
    select: {
      id: true,
      startsAt: true,
      appointment: { select: BOOKING_TITLE_SELECT },
    },
    relationLoadStrategy: "join",
  });
  return new Map(
    rows.map((r) => [
      r.id,
      { startsAt: r.startsAt, planTitle: bookingTitleOf(r.appointment) },
    ]),
  );
}
