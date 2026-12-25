import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { PrismaLike } from "@/lib/prisma";
import type { CompletionRequirement } from "@/lib/cron/operational-health";
import { TICK_CLAIM_JOB } from "@/lib/cron/schedule";

/**
 * The first tick of each release lists every target it schedules under this key
 * on its claim row, which dates when production first knew of a job.
 */
export const TARGETS_RESULT_KEY = "targets";

const MINUTE_MS = 60_000;
const releaseSchema = z.object({ appRelease: z.string().nullable() });

async function newestTickRelease(
  db: PrismaLike,
  environment: string,
): Promise<string | null | undefined> {
  const row = await db.systemJobExecution.findFirst({
    where: { jobName: TICK_CLAIM_JOB, environment },
    orderBy: { startedAt: "desc" },
    select: { result: true },
  });
  return releaseSchema.safeParse(row?.result).data?.appRelease;
}

/** An unreadable history lists the targets again: a reader takes the earliest listing. */
export async function isFirstTickOf(
  db: PrismaLike,
  environment: string,
  release: string | null,
): Promise<boolean> {
  return newestTickRelease(db, environment).then(
    (newest) => newest !== release,
    () => true,
  );
}

const listedSchema = z.array(
  z.object({ target: z.string(), firstListedAt: z.date() }),
);

/**
 * Which of these overdue jobs are new: no run has ended, and either first
 * listed less than one freshness budget ago or not listed yet because the
 * serving release has not ticked. Any other missing evidence stays overdue.
 */
export async function readNewJobs(
  db: PrismaLike,
  environment: string,
  overdue: readonly CompletionRequirement[],
  now: Date,
): Promise<ReadonlySet<string>> {
  if (overdue.length === 0) return new Set();
  const ran = await db.systemJobExecution.groupBy({
    by: ["jobName"],
    where: {
      environment,
      jobName: { in: overdue.map((job) => job.jobName) },
      // A first run still going is no evidence yet.
      status: { not: "RUNNING" },
    },
  });
  const known = new Set(ran.map((row) => row.jobName));
  const neverRan = overdue.filter((job) => !known.has(job.jobName));
  if (neverRan.length === 0) return new Set();
  const listed = listedSchema.parse(
    await db.$queryRaw(Prisma.sql`
      SELECT listed.target, min(s."startedAt") AS "firstListedAt"
      FROM "SystemJobExecution" s
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(s."result"->(${TARGETS_RESULT_KEY}::text)) = 'array'
          THEN s."result"->(${TARGETS_RESULT_KEY}::text) ELSE '[]'::jsonb END
      ) AS listed(target)
      WHERE s."jobName" = ${TICK_CLAIM_JOB}
        AND s."environment" = ${environment}
        AND listed.target IN (${Prisma.join(neverRan.map((job) => job.target))})
      GROUP BY 1`),
  );
  const firstListedAt = new Map(
    listed.map((row) => [row.target, row.firstListedAt]),
  );
  const awaitingFirstTick =
    (await newestTickRelease(db, environment)) !==
    (process.env.BUILD_SHA ?? null);
  return new Set(
    neverRan
      .filter((job) => {
        const at = firstListedAt.get(job.target);
        return at
          ? now.getTime() - at.getTime() <= job.maxAgeMinutes * MINUTE_MS
          : awaitingFirstTick;
      })
      .map((job) => job.jobName),
  );
}
