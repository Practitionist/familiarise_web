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
 * `duplicate` and probes nothing. `idle` lists the targets to skip; they are
 * recorded on the claim row before the answer, or none is skipped.
 */
export async function POST(request: NextRequest) {
  const secret = process.env.CRON_SECRET || process.env.VERCEL_CRON_SECRET;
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
  const { tickId, slot, due, host, release } = parsed.data;
  const { default: prisma } = await import("@/lib/prisma").catch(() => ({
    default: null,
  }));
  if (!prisma) return unavailable();
  const now = new Date();
  const claim = {
    outcome: "completed",
    reason: "tick-claim",
    environment: jobEnvironment(),
    tickId,
    slot,
    host: host ?? null,
    tickerRelease: release ?? null,
    appRelease: process.env.BUILD_SHA ?? null,
    receiptSkewMs: now.getTime() - Date.parse(slot),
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
        triggeredBy: "cron",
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
  const { idle, pendingAges } = await import("@/lib/cron/idle-probe")
    .then(({ probeTick }) => probeTick(due, prisma))
    .catch(() => ({ idle: [], pendingAges: null }));
  const recorded =
    idle.length === 0 ||
    (await prisma.systemJobExecution
      .updateMany({
        where: { id: tickId, jobName: TICK_CLAIM_JOB },
        data: {
          result: { ...claim, [IDLE_RESULT_KEY]: idle, idleCount: idle.length },
        },
      })
      .then(({ count }) => count === 1)
      .catch(() => false));
  return NextResponse.json(
    {
      claim: "owned",
      idle: recorded ? idle : [],
      ...(pendingAges ? { pendingAges } : {}),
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
