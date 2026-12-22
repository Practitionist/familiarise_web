import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { bearerMatches } from "@/lib/cron/cleanup-route";
import {
  assessOperationalCompletions,
  OPERATIONAL_COMPLETION_REQUIREMENTS,
} from "@/lib/cron/operational-health";
import {
  OPS_DIGEST_JOB,
  opsDigestRunResultSchema,
} from "@/lib/observability/ops-digest-summary";
import { isExpectedConfigSkip } from "@/lib/cron/config-skip";
import { collectionsAreLive } from "@/lib/payments/core/razorpay-key-mode";
import type { Db } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";

export const dynamic = "force-dynamic";
const HEADERS = { "Cache-Control": "no-store", Vary: "Authorization" };
const skipResultSchema = z.object({ reason: z.string() });

type JobVerdict = ReturnType<
  typeof assessOperationalCompletions
>["jobs"][number];

/** A paging job whose newest run is a config skip, with no completed or partial run since. */
function skipCandidates(jobs: readonly JobVerdict[]) {
  const at = (iso: string | null) => (iso === null ? 0 : Date.parse(iso));
  return jobs.flatMap((job) =>
    job.tier === "paging" &&
    job.lastConfigSkipAt !== null &&
    at(job.lastConfigSkipAt) >
      Math.max(at(job.lastCompletedAt), at(job.lastPartialAt))
      ? [
          {
            jobName: job.jobName,
            tier: job.tier,
            lastSeenAt: job.lastConfigSkipAt,
            maxAgeMinutes: job.maxAgeMinutes,
          },
        ]
      : [],
  );
}

/**
 * Once collections are live, a paging job left skipping for a missing setting pages at once, unless
 * its reason is an expected skip; a reason that cannot be read pages.
 */
async function promptConfigSkips(
  db: Db,
  skipWhere: Prisma.SystemJobExecutionWhereInput,
  jobs: readonly JobVerdict[],
  now: Date,
) {
  const candidates = skipCandidates(jobs);
  if (candidates.length === 0) return [];
  // The skip rows the verdicts were dated from, read back only as far as each job's budget.
  const rows = await db.systemJobExecution.findMany({
    where: {
      ...skipWhere,
      OR: candidates.map((job) => ({
        jobName: job.jobName,
        startedAt: {
          gte: new Date(now.getTime() - job.maxAgeMinutes * 60_000),
        },
        endedAt: new Date(job.lastSeenAt),
      })),
    },
    select: { jobName: true, result: true },
  });
  return candidates.flatMap((job) => {
    const reason =
      skipResultSchema.safeParse(
        rows.find((row) => row.jobName === job.jobName)?.result,
      ).data?.reason ?? null;
    const { jobName, tier, lastSeenAt } = job;
    return isExpectedConfigSkip(reason)
      ? []
      : [{ jobName, tier, reason, lastSeenAt }];
  });
}

/**
 * Verdicts the daily digest stored on its newest completed run row: one
 * indexed read, so a poll never recomputes them.
 */
async function readDigestVerdicts(db: Db, environment: string) {
  const row = await db.systemJobExecution.findFirst({
    where: {
      jobName: OPS_DIGEST_JOB,
      status: "COMPLETED",
      environment,
    },
    orderBy: { startedAt: "desc" },
    select: { result: true },
  });
  const summary = opsDigestRunResultSchema.safeParse(row?.result).data?.summary;
  const releaseLag = summary?.releaseLag ?? null;
  return {
    reasons: releaseLag?.overdue ? ["RELEASE_LAG_OVERDUE"] : [],
    releaseLag,
  };
}

/**
 * The queue gauges read now, uncached. Published beside the verdict, never in it:
 * backlog age pages through its own alerts, and a failed sample reads as unknown.
 * `notRead` names each gauge the sample does not carry, which is unknown too.
 */
async function readBacklog(db: Db, now: Date) {
  const { gaugesNotRead, gaugesOverLimit, samplePendingAges } =
    await import("@/lib/cron/pending-ages");
  const ages = await samplePendingAges(db, now);
  return ages
    ? {
        status: "sampled" as const,
        sampledAt: now.toISOString(),
        ages,
        overLimit: gaugesOverLimit(ages),
        notRead: gaugesNotRead(ages),
      }
    : { status: "unknown" as const, sampledAt: null };
}

/** Read-only external absence probe; never invokes or repairs a job. */
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !bearerMatches(request.headers.get("authorization"), secret)) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }
  const environment =
    process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ??
    process.env.SENTRY_ENVIRONMENT;
  if (!environment) {
    return NextResponse.json(
      { healthy: false, error: "JOB_ENVIRONMENT_UNCONFIGURED" },
      { status: 503, headers: HEADERS },
    );
  }
  try {
    const { default: prisma } = await import("@/lib/prisma");
    const { configSkipWhere, readCompletionEvidence } =
      await import("@/lib/cron/completion-evidence");
    const now = new Date();
    const paging = OPERATIONAL_COMPLETION_REQUIREMENTS.filter(
      (job) => job.tier === "paging",
    );
    // Watched jobs belong to the console and the digest.
    const evidence = await readCompletionEvidence(
      prisma,
      environment,
      paging,
      now,
    );
    const report = assessOperationalCompletions({
      ...evidence,
      now,
      tier: "paging",
    });
    // The last day's config-skip reasons, listed for operators.
    const skips = await prisma.systemJobExecution
      .findMany({
        where: {
          ...configSkipWhere(environment),
          createdAt: { gte: new Date(now.getTime() - 26 * 60 * 60 * 1000) },
        },
        distinct: ["jobName"],
        orderBy: { createdAt: "desc" },
        select: { jobName: true, createdAt: true, result: true },
        take: 50,
      })
      .catch(() => []);
    const configSkips = skips.map((row) => ({
      jobName: row.jobName,
      reason: skipResultSchema.safeParse(row.result).data?.reason ?? null,
      at: row.createdAt.toISOString(),
    }));
    const standingConfigSkips = collectionsAreLive()
      ? await promptConfigSkips(
          prisma,
          configSkipWhere(environment),
          report.jobs,
          now,
        )
      : [];
    const digest = await readDigestVerdicts(prisma, environment);
    const backlog = await readBacklog(prisma, now);
    const reasons = [
      ...(report.healthy ? [] : ["JOB_OVERDUE"]),
      ...(standingConfigSkips.length > 0 ? ["STANDING_CONFIG_SKIP"] : []),
      ...digest.reasons,
    ];
    const healthy = reasons.length === 0;
    return NextResponse.json(
      {
        ...report,
        healthy,
        reasons,
        configSkips,
        standingConfigSkips,
        releaseLag: digest.releaseLag,
        backlog,
        buildSha: process.env.BUILD_SHA ?? null,
      },
      {
        status: healthy ? 200 : 503,
        headers: HEADERS,
      },
    );
  } catch {
    return NextResponse.json(
      { healthy: false, error: "JOB_HISTORY_UNAVAILABLE" },
      { status: 503, headers: HEADERS },
    );
  }
}
