import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { bearerMatches } from "@/lib/cron/cleanup-route";
import { IDLE_RESULT_KEY } from "@/lib/cron/idle-skips";
import { jobEnvironment } from "@/lib/cron/run-outcome";
import { TARGETS, TICK_CLAIM_JOB } from "@/lib/cron/schedule";
import { isUniqueViolation } from "@/lib/db/pg-errors";

export const dynamic = "force-dynamic";
const HEADERS = { "Cache-Control": "no-store", Vary: "Authorization" };
const KNOWN_TARGETS: ReadonlySet<string> = new Set(TARGETS);

const provenance = z
  .string()
  .max(100)
  .regex(/^[\w.:-]+$/);

const claimSchema = z.object({
  tickId: z.string().uuid(),
  slot: z.string().datetime(),
  attempt: z.string().uuid(),
  host: provenance.optional(),
  release: provenance.optional(),
  due: z
    .string()
    .optional()
    .transform((raw) =>
      (raw ?? "").split(",").filter((name) => KNOWN_TARGETS.has(name)),
    ),
});

/**
 * Claims one five-minute ticker slot, then probes its due targets for work. The
 * tick id is the row's primary key, so a second dispatch of the same slot is a
 * `duplicate` and probes nothing. `idle` lists the targets to skip; the skips
 * become evidence only when the claimer's finish report confirms them.
 */
export async function POST(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !bearerMatches(request.headers.get("authorization"), secret)) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }
  const parsed = claimSchema.safeParse(
    Object.fromEntries(request.nextUrl.searchParams),
  );
  if (!parsed.success) {
    return NextResponse.json(
      { error: "INVALID_TICK_CLAIM" },
      { status: 400, headers: HEADERS },
    );
  }
  const { tickId, slot, due, attempt, host, release } = parsed.data;
  const { default: prisma } = await import("@/lib/prisma").catch(() => ({
    default: null,
  }));
  if (!prisma) return unavailable();
  const now = new Date();
  const appRelease = process.env.BUILD_SHA ?? null;
  const { TARGETS_RESULT_KEY, isFirstTickOf } =
    await import("@/lib/cron/new-jobs");
  const claim = {
    reason: "tick-claim",
    tickId,
    slot,
    attempt,
    host: host ?? null,
    tickerRelease: release ?? null,
    appRelease,
    receiptSkewMs: now.getTime() - Date.parse(slot),
    ...((await isFirstTickOf(prisma, jobEnvironment(), appRelease))
      ? { [TARGETS_RESULT_KEY]: TARGETS }
      : {}),
  };
  try {
    await prisma.systemJobExecution.create({
      data: {
        id: tickId,
        jobId: TICK_CLAIM_JOB,
        jobName: TICK_CLAIM_JOB,
        status: "COMPLETED",
        startedAt: now,
        endedAt: now,
        durationMs: 0,
        trigger: "CRON",
        environment: jobEnvironment(),
        outcome: "COMPLETED",
        result: { ...claim, [IDLE_RESULT_KEY]: [], idleCount: 0 },
      },
      select: { id: true },
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return NextResponse.json({ claim: "duplicate" }, { headers: HEADERS });
    }
    return unavailable();
  }
  // A probe that cannot run skips nothing; the slot stays claimed.
  const { idle } = await import("@/lib/cron/idle-probe")
    .then(({ probeTick }) => probeTick(due, prisma))
    .catch(() => ({ idle: [] }));
  return NextResponse.json({ claim: "owned", idle }, { headers: HEADERS });
}

const count = z.number().int().nonnegative();
const finishSchema = z
  .object({
    claim: z.enum(["owned", "uncertain"]),
    admitted: count,
    skippedIdle: z.array(z.enum(TARGETS)).max(TARGETS.length),
    deferred: count,
    ok: count,
    accepted: count,
    held: count,
    failed: count,
    durationMs: count,
  })
  .strict();
const finishQuerySchema = z.object({
  tickId: z.string().uuid(),
  attempt: z.string().uuid(),
});
const claimRowSchema = z.object({ attempt: z.string() }).catchall(z.unknown());

/**
 * The tick's finish report: its dispatch counts join the claim row of the same
 * attempt, once, and the queue gauges are sampled here, outside slot admission.
 * Another attempt's report, or one for a claim that never committed, records nothing.
 */
export async function PATCH(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !bearerMatches(request.headers.get("authorization"), secret)) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }
  const query = finishQuerySchema.safeParse(
    Object.fromEntries(request.nextUrl.searchParams),
  );
  const report = finishSchema.safeParse(await request.json().catch(() => null));
  if (!query.success || !report.success) {
    return NextResponse.json(
      { error: "INVALID_TICK_FINISH" },
      { status: 400, headers: HEADERS },
    );
  }
  const { tickId, attempt } = query.data;
  const { default: prisma } = await import("@/lib/prisma").catch(() => ({
    default: null,
  }));
  if (!prisma) return unavailable();
  const finishedAt = new Date().toISOString();
  const recorded = await prisma.systemJobExecution
    .findUnique({ where: { id: tickId }, select: { result: true } })
    .then(async (row) => {
      const prior = claimRowSchema.safeParse(row?.result);
      if (!prior.success || prior.data.attempt !== attempt) return false;
      const { toInputJson } = await import("@/lib/webhooks/event-log");
      const { skippedIdle, ...dispatch } = report.data;
      // Idle evidence is only what the claimer confirms it skipped; `durationMs` 0 means unfinished.
      const { count: written } = await prisma.systemJobExecution.updateMany({
        where: { id: tickId, jobName: TICK_CLAIM_JOB, durationMs: 0 },
        data: {
          durationMs: Math.max(1, dispatch.durationMs),
          result: toInputJson({
            ...prior.data,
            [IDLE_RESULT_KEY]: skippedIdle,
            idleCount: skippedIdle.length,
            dispatch: { ...dispatch, idle: skippedIdle.length, finishedAt },
          }),
        },
      });
      return written === 1;
    })
    .catch(() => false);
  const pendingAges = await import("@/lib/cron/pending-ages")
    .then(({ samplePendingAges }) => samplePendingAges(prisma))
    .catch(() => null);
  return NextResponse.json(
    {
      recorded,
      pendingAges,
      sampledAt: pendingAges ? new Date().toISOString() : null,
    },
    { headers: HEADERS },
  );
}

function unavailable() {
  return NextResponse.json(
    { error: "TICK_CLAIM_UNAVAILABLE" },
    { status: 503, headers: HEADERS },
  );
}
