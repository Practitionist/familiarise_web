/**
 * @jest-environment node
 */

/**
 * A host pins batch A as batch B's recording source. The slot rule offers A's
 * same-session recording on B whenever B's own session has nothing playable,
 * before or after it is held, and playback admits exactly what B's slot lists.
 * The rows come from an in-memory plan that answers the loader's queries.
 */

jest.mock("server-only", () => ({}));
jest.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock("../../lib/observability/betterstack-telemetry", () => ({
  __esModule: true,
  emitTelemetryLog: jest.fn(async () => "skipped"),
  setTelemetryOutcomeSink: jest.fn(),
}));
jest.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: jest.fn(),
}));
jest.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: async () => ({ session: await getSession() }),
}));
jest.mock("../../lib/stream/recording-service", () => ({
  __esModule: true,
  RecordingService: { getRecordingById: jest.fn() },
}));
jest.mock("../../lib/stream/recording-storage", () => ({
  __esModule: true,
  getBestRecordingUrl: jest.fn(() => "https://signed.example/play.mp4"),
}));
jest.mock("../../lib/stream/recording-retention", () => ({
  __esModule: true,
  recordingRetentionLabels: jest.fn(async () => new Map()),
  purgeExpiredRecordingAssets: jest.fn(),
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findMany: jest.fn(), findFirst: jest.fn() },
    appointmentOccurrence: { findMany: jest.fn() },
    recording: { findMany: jest.fn(), count: jest.fn(async () => 0) },
    $transaction: (reads: Promise<unknown>[]) => Promise.all(reads),
    user: { findMany: jest.fn(async () => []), findUnique: jest.fn() },
    organization: { findMany: jest.fn(async () => []) },
    orgMembership: { findFirst: jest.fn(async () => null) },
  },
}));

import { readFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import type {
  ParticipantStatus,
  RecordingRemovalReason,
  RecordingStatus,
} from "@prisma/client";

import prisma from "../../lib/prisma";
import { getSession } from "../../lib/auth-server";
import { RecordingService } from "../../lib/stream/recording-service";
import { listRecordingsScoped } from "@/lib/api/scope/list-recordings";
import { GET } from "../../app/api/stream/recordings/[recordingId]/route";
import { rowBadge } from "@/lib/stream/recording-copy";
import {
  loadRecordingView,
  viewerPlaybackAccess,
  type RecordingSlot,
} from "@/lib/stream/recording-slots";
import { timelineRows } from "@/lib/stream/recording-timeline";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const NOW = new Date();
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

type Kind = "CLASS" | "WEBINAR";

interface Rec {
  id: string;
  status: RecordingStatus;
  removalReason?: RecordingRemovalReason;
  /** Copied to our own storage (`PLATFORM`), not only on Stream's. */
  durable: boolean;
}

interface Session {
  ordinal: number;
  /** Days from now the session ends; negative is past. */
  endsIn: number;
  recordings: Rec[];
}

interface Run {
  appointmentId: string;
  instanceId: string;
  pinned: string | null;
  sessions: Session[];
  seats: Record<string, { status: ParticipantStatus; createdAt: Date }>;
  /** Payment rows on the run, each in its payer's name, with their refunds. */
  payments?: Payment[];
}

interface Payment {
  userId: string;
  amountPaise: number;
  paymentIntent: string;
  refunds: {
    amountPaise: number;
    status: "SUCCEEDED" | "PENDING";
    metadata: { source: string } | null;
  }[];
}

interface World {
  kind: Kind;
  planId: string;
  lateJoinersGetPastRecordings: boolean;
  runs: Run[];
}

let world: World;

function occurrence(run: Run, session: Session) {
  const endsAt = at(session.endsIn);
  const startsAt = new Date(endsAt.getTime() - HOUR);
  return {
    id: `${run.appointmentId}-occ-${session.ordinal}`,
    ordinal: session.ordinal,
    startsAt,
    endsAt,
    completionStatus: session.endsIn < 0 ? "COMPLETED" : "SCHEDULED",
    voidedAt: null,
    meeting: {
      endedAt: null,
      recordingConsents: [],
      recordings: session.recordings.map((r) => ({
        id: r.id,
        title: r.id,
        status: r.status,
        durationInMinutes: 30,
        recordedAt: new Date(startsAt.getTime() + 60_000),
        removedAt: r.removalReason ? at(-1) : null,
        removalReason: r.removalReason ?? null,
      })),
    },
  };
}

const firstStart = (run: Run) =>
  Math.min(...run.sessions.map((s) => occurrence(run, s).startsAt.getTime()));

function bookingRow(run: Run) {
  const groupPlan = {
    id: world.planId,
    title: "Plan",
    expertProfileId: "host",
    organizationId: null,
    collaborators: [],
  };
  return {
    id: run.appointmentId,
    appointmentType: world.kind,
    consultation: null,
    mentorship: null,
    trial: null,
    webinar:
      world.kind === "WEBINAR"
        ? {
            id: run.instanceId,
            sharedRecordingsFromId: run.pinned,
            webinarPlan: {
              ...groupPlan,
              shareRecordingsWithAllAttendees: false,
            },
          }
        : null,
    class:
      world.kind === "CLASS"
        ? {
            id: run.instanceId,
            schedulingPeriodStartsAt: new Date(firstStart(run)),
            sharedRecordingsFromId: run.pinned,
            classPlan: {
              ...groupPlan,
              lateJoinersGetPastRecordings: world.lateJoinersGetPastRecordings,
              classContents: [],
            },
          }
        : null,
  };
}

function runRow(run: Run, session: Session) {
  return {
    ...occurrence(run, session),
    appointmentId: run.appointmentId,
    appointment: {
      webinar:
        world.kind === "WEBINAR"
          ? { id: run.instanceId, webinarPlanId: world.planId }
          : null,
      class:
        world.kind === "CLASS"
          ? {
              id: run.instanceId,
              classPlanId: world.planId,
              schedulingPeriodStartsAt: new Date(firstStart(run)),
            }
          : null,
      occurrences: [{ startsAt: new Date(firstStart(run)) }],
    },
  };
}

const ENTITLED = new Set<ParticipantStatus>(["CONFIRMED", "ATTENDED"]);
const PLAYABLE = new Set<RecordingStatus>([
  "READY",
  "TRANSFERRING",
  "AVAILABLE",
]);
const runById = (id: string) => world.runs.find((r) => r.appointmentId === id);
const runOfInstance = (id: string | undefined) =>
  world.runs.find((r) => r.instanceId === id);

interface RunWhere {
  id?: string;
  classPlanId?: string;
  webinarPlanId?: string;
  sharedRecordingsFromId?: string;
}

interface BookingArgs {
  distinct?: unknown;
  where: {
    id: { in?: string[]; not?: string };
    class?: RunWhere;
    webinar?: RunWhere;
    OR?: { participants?: { some: { userId: string } } }[];
  };
  select?: {
    participants?: { where: { userId: string } };
    payments?: { where: { userId: string } };
  };
}

interface OccurrenceArgs {
  where: {
    OR: {
      ordinal: { in: number[] };
      appointment: { class?: RunWhere; webinar?: RunWhere };
    }[];
  };
  orderBy: { ordinal?: string; endsAt?: string }[];
  select: {
    meeting: {
      select: {
        recordings: { where?: { status?: string; storageType?: string } };
      };
    };
  };
}

const userIdOf = ({ where }: { where: { id: string } }) => where.id;

// The loader's queries, answered from `world` the way Postgres would.
function answerQueries() {
  (prisma.user.findUnique as jest.Mock).mockImplementation(
    async (args: { where: { id: string } }) =>
      userIdOf(args) === "u-host"
        ? { expertProfile: { id: "host" }, learnerProfile: null }
        : {
            expertProfile: null,
            learnerProfile: { id: `cp-${userIdOf(args)}` },
          },
  );
  (prisma.appointment.findFirst as jest.Mock).mockImplementation(
    async ({ where }: { where: { id: string } }) => {
      const run = runById(where.id);
      return run ? bookingRow(run) : null;
    },
  );
  (prisma.appointment.findMany as jest.Mock).mockImplementation(
    async (args: BookingArgs) => {
      if (args.distinct) return [{ appointmentType: world.kind }];
      const { id } = args.where;
      if (id.in) {
        const userId = args.select?.participants?.where.userId ?? "";
        return id.in.flatMap((appointmentId) => {
          const run = runById(appointmentId);
          if (!run) return [];
          const seat = run.seats[userId];
          return [
            {
              ...bookingRow(run),
              // The room's seat rule, counted by the select's filtered `_count`.
              _count: {
                participants: seat && ENTITLED.has(seat.status) ? 1 : 0,
              },
              participants: seat
                ? [{ ...seat, paymentId: null, payment: null }]
                : [],
              payments: (run.payments ?? [])
                .filter((p) => p.userId === args.select?.payments?.where.userId)
                .map((p, i) => ({ id: `pay-${i}`, description: null, ...p })),
              occurrences: run.sessions.map((s) => occurrence(run, s)),
            },
          ];
        });
      }
      // The cross-run read: other runs of the plan where the viewer holds an entitled seat.
      const relation = args.where.class ?? args.where.webinar ?? {};
      const userId = args.where.OR?.[0]?.participants?.some.userId ?? "";
      return world.runs
        .filter(
          (run) =>
            run.appointmentId !== id.not &&
            (relation.classPlanId ?? relation.webinarPlanId) === world.planId &&
            (!("sharedRecordingsFromId" in relation) ||
              relation.sharedRecordingsFromId === run.pinned) &&
            ENTITLED.has(run.seats[userId]?.status ?? "CANCELLED"),
        )
        .map((run) => ({ id: run.appointmentId }));
    },
  );
  (prisma.appointmentOccurrence.findMany as jest.Mock).mockImplementation(
    async (args: OccurrenceArgs) => {
      const clauses = args.where.OR;
      if (args.orderBy[0]?.ordinal) {
        // The pinned runs' sessions, with only the recordings the select's filter admits.
        const filter = args.select.meeting.select.recordings.where ?? {};
        return clauses.flatMap((clause) => {
          const target =
            clause.appointment.class ?? clause.appointment.webinar ?? {};
          const run = runOfInstance(target.id);
          const planId = target.classPlanId ?? target.webinarPlanId;
          if (!run || planId !== world.planId) return [];
          return run.sessions
            .filter((s) => clause.ordinal.in.includes(s.ordinal))
            .map((s) =>
              runRow(run, {
                ...s,
                recordings: s.recordings.filter(
                  (r) =>
                    r.status === filter.status &&
                    (filter.storageType !== "PLATFORM" || r.durable),
                ),
              }),
            );
        });
      }
      // Catch-up candidates: ended sessions of the plan with something playable.
      return clauses
        .flatMap((clause) =>
          world.runs.flatMap((run) =>
            run.sessions
              .filter(
                (s) =>
                  clause.ordinal.in.includes(s.ordinal) &&
                  s.endsIn < 0 &&
                  s.recordings.some((r) => PLAYABLE.has(r.status)),
              )
              .map((s) => runRow(run, s)),
          ),
        )
        .sort(
          (a, b) =>
            b.endsAt.getTime() - a.endsAt.getTime() ||
            a.appointmentId.localeCompare(b.appointmentId),
        );
    },
  );
  (RecordingService.getRecordingById as jest.Mock).mockImplementation(
    async (id: string) => {
      for (const run of world.runs) {
        for (const s of run.sessions) {
          const r = s.recordings.find((rec) => rec.id === id);
          if (!r) continue;
          return {
            id,
            title: id,
            status: r.status,
            storageType: r.durable ? "PLATFORM" : "STREAM_S3",
            durationInMinutes: 30,
            recordedAt: at(s.endsIn),
            resolution: null,
            streamUrlExpiresAt: null,
            createdAt: at(s.endsIn),
            thumbnailUrl: null,
            organizationId: null,
            removedAt: null,
            removalReason: r.removalReason ?? null,
            meeting: {
              id: `${run.appointmentId}-m-${s.ordinal}`,
              streamCallId: null,
              organizationId: null,
              occurrence: {
                appointmentId: run.appointmentId,
                ordinal: s.ordinal,
                expertProfileId: "host",
              },
            },
          };
        }
      }
      return null;
    },
  );
}

const OWN_STATES = ["not_held", "held_playable", "held_none"] as const;
const SOURCE_STATES = [
  "available",
  "expired",
  "absent",
  "stream_copy",
] as const;
type Own = (typeof OWN_STATES)[number];
type Source = (typeof SOURCE_STATES)[number];

function sourceRecordings(source: Source, id: string): Rec[] {
  switch (source) {
    case "available":
      return [{ id, status: "AVAILABLE", durable: true }];
    case "expired":
      return [
        { id, status: "EXPIRED", removalReason: "RETENTION", durable: false },
      ];
    case "stream_copy":
      return [{ id, status: "READY", durable: false }];
    case "absent":
      return [];
  }
}

function ownSession(own: Own, recordingId: string): Session {
  if (own === "not_held") return { ordinal: 1, endsIn: 2, recordings: [] };
  return {
    ordinal: 1,
    endsIn: -5,
    recordings:
      own === "held_playable"
        ? [{ id: recordingId, status: "AVAILABLE", durable: true }]
        : [],
  };
}

const seat = (daysAgo = 60) => ({
  status: "CONFIRMED" as ParticipantStatus,
  createdAt: at(-daysAgo),
});

/** A is pinned by B; C is another batch of the plan with no pin. */
function plan(kind: Kind, own: Own, source: Source): World {
  return {
    kind,
    planId: "plan-1",
    lateJoinersGetPastRecordings: false,
    runs: [
      {
        appointmentId: "A",
        instanceId: "inst-A",
        pinned: null,
        sessions: [
          {
            ordinal: 1,
            endsIn: -20,
            recordings: sourceRecordings(source, "rec-a1"),
          },
        ],
        seats: { "u-a": seat() },
      },
      {
        appointmentId: "B",
        instanceId: "inst-B",
        pinned: "inst-A",
        sessions: [ownSession(own, "rec-b1")],
        seats: { "u-b": seat() },
      },
      {
        appointmentId: "C",
        instanceId: "inst-C",
        pinned: null,
        sessions: [ownSession(own, "rec-c1")],
        seats: { "u-c": seat() },
      },
    ],
  };
}

const VIEWERS = {
  learner_b: { userId: "u-b", appointmentId: "B" },
  learner_a: { userId: "u-a", appointmentId: "A" },
  learner_c: { userId: "u-c", appointmentId: "C" },
  host: { userId: "u-host", appointmentId: "B" },
} as const;
type Viewer = keyof typeof VIEWERS;

async function slotOne(viewer: Viewer): Promise<RecordingSlot | undefined> {
  const { userId, appointmentId } = VIEWERS[viewer];
  const view = await loadRecordingView(appointmentId, userId, NOW);
  return view?.slots.find((s) => s.ordinal === 1);
}

async function play(viewer: Viewer, recordingId: string) {
  const { userId } = VIEWERS[viewer];
  (getSession as jest.Mock).mockResolvedValue({
    user: {
      id: userId,
      role: "USER",
      expertProfileId: userId === "u-host" ? "host" : null,
    },
  });
  const res = await GET(
    new NextRequest(`http://localhost/api/stream/recordings/${recordingId}`),
    { params: Promise.resolve({ recordingId }) },
  );
  const body = await res.json();
  return {
    status: res.status,
    code: body.code,
    url: body.recording?.playbackUrl,
  };
}

const parts = (slot: RecordingSlot | undefined) =>
  slot?.parts.map((p) => p.recordingId) ?? [];

/** The pinning batch's slot: own playable first, then the pin, then catch-up, then its own state. */
function expectedOnB(kind: Kind, own: Own, source: Source, host: boolean) {
  if (own === "held_playable") return { state: "recorded", parts: ["rec-b1"] };
  if (source === "available") return { state: "shared", parts: ["rec-a1"] };
  if (own === "not_held") return { state: "upcoming", parts: [] };
  // A copy still on Stream's storage is never shared, but a class catches up from it.
  if (source === "stream_copy" && kind === "CLASS" && !host) {
    return { state: "catch_up", parts: ["rec-a1"] };
  }
  return { state: "not_recorded", parts: [] };
}

/** A learner on C sees A's recording only through catch-up, never through B's pin. */
function cCatchesUpFromA(kind: Kind, own: Own, source: Source) {
  return (
    kind === "CLASS" &&
    own === "held_none" &&
    (source === "available" || source === "stream_copy")
  );
}

const MATRIX = (["CLASS", "WEBINAR"] as const).flatMap((kind) =>
  OWN_STATES.flatMap((own) =>
    SOURCE_STATES.map((source) => [kind, own, source] as const),
  ),
);

beforeEach(() => {
  answerQueries();
});

describe("slot resolution through the real view", () => {
  it.each(MATRIX)(
    "%s, own session %s, source %s",
    async (kind, own, source) => {
      world = plan(kind, own, source);

      const onB = await slotOne("learner_b");
      expect({ state: onB?.state, parts: parts(onB) }).toEqual(
        expectedOnB(kind, own, source, false),
      );
      expect(onB?.source?.kind === "shared").toBe(onB?.state === "shared");

      const host = await slotOne("host");
      expect({ state: host?.state, parts: parts(host) }).toEqual(
        expectedOnB(kind, own, source, true),
      );

      const onA = await slotOne("learner_a");
      expect(onA?.state).not.toBe("shared");
      expect(parts(onA).includes("rec-a1")).toBe(
        source === "available" || source === "stream_copy",
      );

      const onC = await slotOne("learner_c");
      expect(onC?.state).not.toBe("shared");
      expect(parts(onC).includes("rec-a1")).toBe(
        cCatchesUpFromA(kind, own, source),
      );
    },
  );

  it("marks the host's shared slot and labels the learner's by the source batch", async () => {
    world = plan("CLASS", "not_held", "available");
    const started = new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      timeZone: "Asia/Kolkata",
    }).format(new Date(firstStart(world.runs[0]!)));
    const badge = async (viewer: Viewer) => {
      const { userId, appointmentId } = VIEWERS[viewer];
      const view = await loadRecordingView(appointmentId, userId, NOW);
      return rowBadge(timelineRows(view!)[0]!, (iso) => iso);
    };
    expect(await badge("learner_b")).toBe(
      `From the batch that started ${started}`,
    );
    expect(await badge("host")).toBe(
      `Shared with this batch · from the batch that started ${started}`,
    );
  });

  it("names a webinar's source a run, for the learner and the host", async () => {
    world = plan("WEBINAR", "not_held", "available");
    const started = new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      timeZone: "Asia/Kolkata",
    }).format(new Date(firstStart(world.runs[0]!)));
    const badge = async (viewer: Viewer) => {
      const { userId, appointmentId } = VIEWERS[viewer];
      const view = await loadRecordingView(appointmentId, userId, NOW);
      return rowBadge(timelineRows(view!)[0]!, (iso) => iso);
    };
    expect(await badge("learner_b")).toBe(
      `From the run that started ${started}`,
    );
    expect(await badge("host")).toBe(
      `Shared with this run · from the run that started ${started}`,
    );
  });

  it("reads only the directly pinned batch, never the pin of its pin", async () => {
    world = plan("CLASS", "not_held", "absent");
    world.runs[0]!.pinned = "inst-D";
    world.runs.push({
      appointmentId: "D",
      instanceId: "inst-D",
      pinned: null,
      sessions: [
        {
          ordinal: 1,
          endsIn: -40,
          recordings: [{ id: "rec-d1", status: "AVAILABLE", durable: true }],
        },
      ],
      seats: {},
    });
    expect(await slotOne("learner_b")).toMatchObject({
      state: "upcoming",
      parts: [],
    });
  });
});

describe("late-join rules apply to a shared slot as to catch-up", () => {
  function lateSeatPlan(pastRecordings: boolean): World {
    const w = plan("CLASS", "held_none", "available");
    w.lateJoinersGetPastRecordings = pastRecordings;
    w.runs[0]!.sessions.push({
      ordinal: 2,
      endsIn: -19,
      recordings: [{ id: "rec-a2", status: "AVAILABLE", durable: true }],
    });
    w.runs[1]!.sessions.push({ ordinal: 2, endsIn: 3, recordings: [] });
    // The seat on B came after B's session 1.
    w.runs[1]!.seats["u-b"] = seat(3);
    return w;
  }

  it("hides a session before the seat unless late joiners get past recordings", async () => {
    world = lateSeatPlan(false);
    const view = await loadRecordingView("B", "u-b", NOW);
    expect(view?.slots.map((s) => [s.state, parts(s)])).toEqual([
      ["before_you_joined", []],
      ["shared", ["rec-a2"]],
    ]);
    await expect(play("learner_b", "rec-a1")).resolves.toMatchObject({
      status: 403,
      code: "LATE_JOIN_HIDDEN",
    });
    await expect(play("learner_b", "rec-a2")).resolves.toMatchObject({
      status: 200,
    });

    world = lateSeatPlan(true);
    expect((await slotOne("learner_b"))?.state).toBe("shared");
    await expect(play("learner_b", "rec-a1")).resolves.toMatchObject({
      status: 200,
    });
  });
});

describe("playback admits exactly what a shared slot lists", () => {
  const RECORDED = MATRIX.filter(([, , source]) => source !== "absent");

  it.each(RECORDED)(
    "%s, own session %s, source %s",
    async (kind, own, source) => {
      world = plan(kind, own, source);
      const signed = { status: 200, url: "https://signed.example/play.mp4" };
      const refused = { status: 403 };
      const gone = { status: 410, code: "GONE" };

      const b = await play("learner_b", "rec-a1");
      const bLists = parts(await slotOne("learner_b")).includes("rec-a1");
      expect(b).toMatchObject(bLists ? signed : refused);
      expect(bLists).toBe(
        own !== "held_playable" &&
          (source === "available" ||
            (source === "stream_copy" &&
              own === "held_none" &&
              kind === "CLASS")),
      );

      expect(await play("learner_a", "rec-a1")).toMatchObject(
        source === "expired" ? gone : signed,
      );
      expect(await play("host", "rec-a1")).toMatchObject(
        source === "expired" ? gone : signed,
      );
      expect(await play("learner_c", "rec-a1")).toMatchObject(
        cCatchesUpFromA(kind, own, source) ? signed : refused,
      );
    },
  );

  it.each(["CANCELLED", "REFUNDED"] as const)(
    "refuses a learner whose seat on the pinning batch is %s",
    async (status) => {
      world = plan("WEBINAR", "not_held", "available");
      world.runs[1]!.seats["u-b"] = { status, createdAt: at(-60) };
      expect(await loadRecordingView("B", "u-b", NOW)).toBeNull();
      await expect(play("learner_b", "rec-a1")).resolves.toMatchObject({
        status: 403,
        code: "FORBIDDEN",
      });
    },
  );

  it("refuses a recording of the source batch at another session", async () => {
    world = plan("WEBINAR", "not_held", "available");
    world.runs[0]!.sessions.push({
      ordinal: 2,
      endsIn: -19,
      recordings: [{ id: "rec-a2", status: "AVAILABLE", durable: true }],
    });
    await expect(play("learner_b", "rec-a1")).resolves.toMatchObject({
      status: 200,
    });
    await expect(play("learner_b", "rec-a2")).resolves.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
  });
});

describe("a refund decides a group learner's playback as it does a 1:1 learner's", () => {
  const refund = (
    amountPaise: number,
    source: string | null = null,
  ): Payment["refunds"][number] => ({
    amountPaise,
    status: "SUCCEEDED",
    metadata: source ? { source } : null,
  });
  const paid = (
    refunds: Payment["refunds"],
    over: Partial<Payment> = {},
  ): Payment => ({
    userId: "u-b",
    amountPaise: 50_000,
    paymentIntent: "order_1",
    refunds,
    ...over,
  });
  const credits = (refunds: Payment["refunds"]) =>
    paid(refunds, { amountPaise: 0, paymentIntent: "free_1" });

  const CASES: [string, Payment[], boolean][] = [
    ["a full refund", [paid([refund(50_000)])], false],
    ["a partial refund", [paid([refund(10_000)])], true],
    ["a free seat with no payment", [], true],
    [
      "a sponsored seat paid in another user's name",
      [paid([], { userId: "u-sponsor" })],
      true,
    ],
    [
      "a repurchase after a full refund",
      [paid([refund(50_000)]), paid([])],
      true,
    ],
    [
      "a credit-funded seat with a partial session-credit return",
      [credits([refund(0, "free-credit-partial")])],
      true,
    ],
    [
      "a credit-funded seat whose credits came back whole",
      [credits([refund(0, "free-credit")])],
      false,
    ],
    [
      "an organisation-paid seat reversed in full",
      [paid([refund(50_000)], { paymentIntent: "org_wallet_1" })],
      false,
    ],
  ];

  /** B's slot 1 plays its own recording, a catch-up from A, or A's pinned recording. */
  const SURFACES = [
    ["own batch", "held_playable", "available", "rec-b1", "recorded"],
    ["catch-up", "held_none", "stream_copy", "rec-a1", "catch_up"],
    ["shared", "not_held", "available", "rec-a1", "shared"],
  ] as const;

  it.each(CASES)("a confirmed seat with %s", async (_case, payments, keeps) => {
    for (const [surface, own, source, recordingId, state] of SURFACES) {
      world = plan("CLASS", own, source);
      world.runs[1]!.payments = payments;
      const view = await loadRecordingView("B", "u-b", NOW);
      const played = await play("learner_b", recordingId);
      const slot = view?.slots[0];
      expect({
        surface,
        listed: slot ? { state: slot.state, parts: parts(slot) } : null,
        status: played.status,
        code: played.code,
      }).toEqual({
        surface,
        listed: keeps ? { state, parts: [recordingId] } : null,
        status: keeps ? 200 : 403,
        code: keeps ? undefined : "FORBIDDEN",
      });
    }
  });

  it("reads only the viewer's own payments on the booking", async () => {
    world = plan("CLASS", "held_playable", "available");
    world.runs[1]!.payments = [paid([refund(50_000)], { userId: "u-other" })];
    expect(await slotOne("learner_b")).toMatchObject({ state: "recorded" });
    const bookingRead = (
      prisma.appointment.findMany as jest.Mock
    ).mock.calls.find(([args]) => args.select?.payments);
    expect(bookingRead?.[0].select.payments.where).toMatchObject({
      userId: "u-b",
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
    });
  });

  it("keeps the host's playback whatever the learners' refunds", async () => {
    world = plan("CLASS", "held_playable", "available");
    world.runs[1]!.payments = [paid([refund(50_000)])];
    expect((await slotOne("host"))?.state).toBe("recorded");
    await expect(play("host", "rec-b1")).resolves.toMatchObject({
      status: 200,
    });
  });
});

describe("the recordings list shows a preview exactly when the viewer could play the recording", () => {
  const refundedInFull = (userId: string): Payment => ({
    userId,
    amountPaise: 50_000,
    paymentIntent: "order_1",
    refunds: [{ amountPaise: 50_000, status: "SUCCEEDED", metadata: null }],
  });

  /** The list's row for a recording of the world, with its preview media set. */
  function listRow(recordingId: string) {
    for (const run of world.runs) {
      for (const s of run.sessions) {
        const r = s.recordings.find((rec) => rec.id === recordingId);
        if (!r) continue;
        return {
          id: r.id,
          title: r.id,
          status: r.status,
          durationInMinutes: 30,
          recordedAt: at(s.endsIn),
          createdAt: at(s.endsIn),
          organizationId: null,
          thumbnailUrl: `https://cdn.example/${r.id}.jpg`,
          meeting: {
            id: `${run.appointmentId}-m-${s.ordinal}`,
            occurrence: {
              ordinal: s.ordinal,
              appointment: {
                id: run.appointmentId,
                appointmentType: world.kind,
                organizationId: null,
              },
            },
          },
          organization: null,
        };
      }
    }
    throw new Error(`no recording ${recordingId}`);
  }

  /** Whether the viewer's list row for each recording carries its thumbnail. */
  async function previews(userId: string, recordingIds: string[]) {
    (prisma.recording.findMany as jest.Mock).mockResolvedValue(
      recordingIds.map(listRow),
    );
    const { items } = await listRecordingsScoped({
      scope: { kind: "personal" },
      userId,
    });
    return Object.fromEntries(
      items.map((item) => [item.id, Boolean(item.thumbnailUrl)]),
    );
  }

  it("hides A's preview from a learner refunded in full on B who reaches A only through B's seat", async () => {
    world = plan("WEBINAR", "not_held", "available");
    world.runs[1]!.payments = [refundedInFull("u-b")];
    expect(await previews("u-b", ["rec-a1"])).toEqual({ "rec-a1": false });
  });

  it("shows A's preview to a learner refunded on A whose own seat on B shares A's recording", async () => {
    world = plan("WEBINAR", "not_held", "available");
    world.runs[0]!.seats["u-b"] = seat();
    world.runs[0]!.payments = [refundedInFull("u-b")];
    expect(await previews("u-b", ["rec-a1"])).toEqual({ "rec-a1": true });
  });

  it("shows the preview to a learner with an ordinary seat", async () => {
    world = plan("CLASS", "held_playable", "available");
    expect(await previews("u-a", ["rec-a1"])).toEqual({ "rec-a1": true });
  });

  it("hides the preview from a learner refunded in full with no other seat", async () => {
    world = plan("CLASS", "held_playable", "available");
    world.runs[0]!.payments = [refundedInFull("u-a")];
    expect(await previews("u-a", ["rec-a1"])).toEqual({ "rec-a1": false });
  });

  it("shows the host every preview, whatever the learners' refunds", async () => {
    world = plan("CLASS", "held_playable", "available");
    world.runs[1]!.payments = [refundedInFull("u-b")];
    expect(await previews("u-host", ["rec-a1", "rec-b1"])).toEqual({
      "rec-a1": true,
      "rec-b1": true,
    });
  });

  it("agrees with playback over every viewer and recording of the sharing matrix", async () => {
    const decided: string[] = [];
    for (const [kind, own, source] of MATRIX) {
      world = plan(kind, own, source);
      world.runs[1]!.payments =
        own === "held_none" ? [refundedInFull("u-b")] : [];
      const recordingIds = world.runs.flatMap((run) =>
        run.sessions.flatMap((s) => s.recordings.map((r) => r.id)),
      );
      for (const viewer of ["u-a", "u-b", "u-c", "u-host"]) {
        const shown = await previews(viewer, recordingIds);
        for (const id of recordingIds) {
          const row = listRow(id);
          const played = await viewerPlaybackAccess(viewer, {
            id,
            appointmentId: row.meeting.occurrence.appointment.id,
            ordinal: row.meeting.occurrence.ordinal,
            expired: row.status === "EXPIRED",
          });
          decided.push(`${kind} ${own} ${source} ${viewer} ${id}`);
          expect({ case: decided.at(-1), shown: shown[id] }).toEqual({
            case: decided.at(-1),
            shown: played.allowed,
          });
        }
      }
    }
    expect(decided.length).toBeGreaterThan(50);
  });
});

describe("retention never reads the pin", () => {
  it("keeps the pin out of the retention modules", () => {
    for (const file of [
      "lib/stream/recording-retention.ts",
      "lib/stream/recording-retention-schedule.ts",
    ]) {
      const source = readFileSync(join(process.cwd(), file), "utf8");
      expect(source).not.toMatch(/sharedRecordings/);
    }
  });
});

describe("a learner's recordings reads are joined, with nested lists ordered", () => {
  const callsOf = (fn: unknown) =>
    (fn as jest.Mock).mock.calls.map((c) => c[0]);

  it("reads the bookings, shared rows, catch-up rows and names in one statement each", async () => {
    world = plan("CLASS", "held_none", "available");
    (prisma.appointment.findMany as jest.Mock).mockClear();
    (prisma.appointmentOccurrence.findMany as jest.Mock).mockClear();
    (prisma.user.findMany as jest.Mock).mockClear();
    (prisma.user.findUnique as jest.Mock).mockClear();
    expect((await slotOne("learner_b"))?.state).toBe("shared");
    expect((await slotOne("learner_c"))?.state).toBe("catch_up");

    const bookingReads = callsOf(prisma.appointment.findMany).filter(
      (a) => a.where.id?.in && !a.distinct,
    );
    const occurrenceReads = callsOf(prisma.appointmentOccurrence.findMany);
    // Shared rows once for B, catch-up rows once for C.
    expect(occurrenceReads).toHaveLength(2);
    for (const read of [
      ...bookingReads,
      ...occurrenceReads,
      ...callsOf(prisma.user.findMany),
      ...callsOf(prisma.user.findUnique),
    ]) {
      expect(read.relationLoadStrategy).toBe("join");
    }

    // The nested lists a consumer reads by position or part number are ordered.
    const sessions = bookingReads[0].select.occurrences;
    expect(sessions.orderBy).toEqual([{ ordinal: "asc" }, { startsAt: "asc" }]);
    for (const select of [
      sessions.select,
      ...occurrenceReads.map((a) => a.select),
    ]) {
      expect(select.meeting.select.recordings.orderBy).toEqual([
        { recordedAt: "asc" },
        { id: "asc" },
      ]);
    }
    expect(sessions.select.meeting.select.recordingConsents).toMatchObject({
      where: {
        meeting: {
          occurrence: { appointment: { webinarId: null, classId: null } },
        },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    for (const read of occurrenceReads) {
      expect(read.select.appointment.select.occurrences).toMatchObject({
        orderBy: { startsAt: "asc" },
        take: 1,
      });
    }
  });
});
