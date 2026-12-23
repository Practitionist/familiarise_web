/**
 * GET /api/backoffice/nav-counts?tree=admin|staff[&detail=1]
 *
 * The queue counts behind the back-office nav badges and, with `detail=1`,
 * the Home tiles. Read-only. Each queue is counted with the SAME `where` as
 * the list it opens (lib/backoffice/queues.ts names the list), and only the
 * queues the tree's capability can open are counted.
 *
 * The badge call issues one `count` per badge queue. The detail call issues
 * one aggregate per queue, which returns its count and its oldest item
 * together, and one count per table of the system backlog. Either way the
 * reads go in one array `$transaction`: an array (not interactive) transaction
 * holds no connection between awaits. The refunds queue is post-filtered in
 * code, so it is read after.
 */

import { DisputeStatus, type PrismaPromise } from "@prisma/client";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import prisma from "@/lib/prisma";
import {
  BACKOFFICE_FORBIDDEN_MESSAGE,
  requireApiAuth,
} from "@/lib/auth-helpers";
import { payoutListWhere } from "@/lib/api/operators/payouts";
import {
  can,
  isBackofficeTree,
  resolveBackofficeCapability,
} from "@/lib/backoffice/capability";
import { backlogCountReads } from "@/lib/backoffice/needs-attention";
import { readRefundNeedsHuman } from "@/lib/backoffice/needs-human";
import {
  HELD_REFERRAL_WHERE,
  OPEN_BREACH_WHERE,
  OPEN_DISPUTE_WHERE,
  OPEN_ERASURE_WHERE,
  OPEN_PRODUCT_REPORT_WHERE,
  PENDING_BLOG_SUBMISSION_WHERE,
  ORG_AWAITING_VERIFICATION_WHERE,
  PENDING_CONSULTANT_VERIFICATION_WHERE,
  PENDING_REPORT_WHERE,
  REPORTED_PRODUCT_WHERE,
  RESPONSE_DUE_DISPUTE_STATUSES,
} from "@/lib/backoffice/queue-predicates";
import {
  QUEUE_KEYS,
  QUEUES,
  type BackofficeNavCounts,
  type QueueDetail,
  type QueueDetails,
  type QueueKey,
} from "@/lib/backoffice/queues";
import { needsHumanWhere } from "@/lib/booking/misses";
import {
  inboxBadgeCountReads,
  inboxViewQueueRead,
} from "@/lib/support/case-read";

const NO_STORE = { "Cache-Control": "private, no-store" };

const COUNT_ALL = { _count: { _all: true } } as const;

/** One aggregate's row: the queue's size and the one `_min` column it asked for. */
const aggregateRow = z.object({
  _count: z.object({ _all: z.number() }),
  _min: z.record(z.string(), z.date().nullable()),
});

function settleAggregate(value: unknown): QueueDetail {
  const row = aggregateRow.parse(value);
  const oldest = Object.values(row._min)[0] ?? null;
  return { count: row._count._all, oldestAt: oldest?.toISOString() ?? null };
}

function settleCount(value: unknown): QueueDetail {
  return { count: z.number().parse(value), oldestAt: null };
}

const disputeGroups = z.array(
  z.object({
    status: z.nativeEnum(DisputeStatus),
    _count: z.object({ _all: z.number() }),
    _min: z.object({
      dueAt: z.date().nullable(),
      createdAt: z.date().nullable(),
    }),
  }),
);

const earliest = (dates: (Date | null)[]): string | null => {
  const times = dates.flatMap((d) => (d ? [d.getTime()] : []));
  return times.length ? new Date(Math.min(...times)).toISOString() : null;
};

/** Open disputes grouped by status: the total, the oldest, and the nearest date a response is due. */
function settleDisputes(value: unknown): QueueDetail {
  const groups = disputeGroups.parse(value);
  return {
    count: groups.reduce((sum, g) => sum + g._count._all, 0),
    oldestAt: earliest(groups.map((g) => g._min.createdAt)),
    respondBy: earliest(
      groups
        .filter((g) => RESPONSE_DUE_DISPUTE_STATUSES.includes(g.status))
        .map((g) => g._min.dueAt),
    ),
  };
}

const reportedProductGroups = z.array(
  z.object({ _min: z.object({ createdAt: z.date().nullable() }) }),
);

/** Open product reports grouped by product: one group per reported product, and the oldest report. */
function settleReportedProducts(value: unknown): QueueDetail {
  const groups = reportedProductGroups.parse(value);
  return {
    count: groups.length,
    oldestAt: earliest(groups.map((g) => g._min.createdAt)),
  };
}

interface QueueRead {
  /** The badge call's statement; only a queue with a badge has one. */
  count?: () => PrismaPromise<number>;
  /** The Home call's statement: the count and the oldest item together. */
  detail: () => PrismaPromise<unknown>;
  settleDetail?: (value: unknown) => QueueDetail;
}

type SingleReadQueue = Exclude<QueueKey, "refunds" | "systemBacklog">;

const isSingleRead = (key: QueueKey): key is SingleReadQueue =>
  key !== "refunds" && key !== "systemBacklog";

/** Every queue Prisma can count in one statement; refunds and the system backlog are read apart. */
function queueReads(
  viewerId: string,
  now: Date,
): Record<SingleReadQueue, QueueRead> {
  const waiting = needsHumanWhere(now);
  const pendingPayouts = payoutListWhere({ status: "PENDING" });
  return {
    // The inbox's default view (Needs reply).
    support: {
      count: () => inboxBadgeCountReads(viewerId)[0],
      detail: () => inboxViewQueueRead(viewerId, "needs-reply"),
    },
    supportAtRisk: {
      detail: () => inboxViewQueueRead(viewerId, "sla-at-risk"),
    },
    reports: {
      count: () =>
        prisma.moderationReport.count({ where: PENDING_REPORT_WHERE }),
      detail: () =>
        prisma.moderationReport.aggregate({
          where: PENDING_REPORT_WHERE,
          ...COUNT_ALL,
          _min: { createdAt: true },
        }),
    },
    // The Products tab lists products, so the queue counts products, not their reports.
    productReports: {
      count: () =>
        prisma.digitalProduct.count({ where: REPORTED_PRODUCT_WHERE }),
      detail: () =>
        prisma.digitalProductReport.groupBy({
          by: ["productId"],
          where: OPEN_PRODUCT_REPORT_WHERE,
          _min: { createdAt: true },
        }),
      settleDetail: settleReportedProducts,
    },
    expertVerification: {
      count: () =>
        prisma.expertProfileVerification.count({
          where: PENDING_CONSULTANT_VERIFICATION_WHERE,
        }),
      detail: () =>
        prisma.expertProfileVerification.aggregate({
          where: PENDING_CONSULTANT_VERIFICATION_WHERE,
          ...COUNT_ALL,
          _min: { submittedAt: true },
        }),
    },
    orgVerification: {
      count: () =>
        prisma.organization.count({ where: ORG_AWAITING_VERIFICATION_WHERE }),
      detail: () =>
        prisma.organization.aggregate({
          where: ORG_AWAITING_VERIFICATION_WHERE,
          ...COUNT_ALL,
          _min: { verificationSubmittedAt: true },
        }),
    },
    blogSubmissions: {
      count: () =>
        prisma.blogSubmission.count({ where: PENDING_BLOG_SUBMISSION_WHERE }),
      detail: () =>
        prisma.blogSubmission.aggregate({
          where: PENDING_BLOG_SUBMISSION_WHERE,
          ...COUNT_ALL,
          _min: { submittedAt: true },
        }),
    },
    sessions: {
      detail: () =>
        prisma.appointmentOccurrence.aggregate({
          where: waiting,
          ...COUNT_ALL,
          _min: { endsAt: true },
        }),
    },
    disputes: {
      count: () => prisma.dispute.count({ where: OPEN_DISPUTE_WHERE }),
      detail: () =>
        prisma.dispute.groupBy({
          by: ["status"],
          where: OPEN_DISPUTE_WHERE,
          ...COUNT_ALL,
          _min: { dueAt: true, createdAt: true },
        }),
      settleDetail: settleDisputes,
    },
    payouts: {
      count: () => prisma.expertPayout.count({ where: pendingPayouts }),
      detail: () =>
        prisma.expertPayout.aggregate({
          where: pendingPayouts,
          ...COUNT_ALL,
          _min: { createdAt: true },
        }),
    },
    heldReferrals: {
      detail: () =>
        prisma.referral.aggregate({
          where: HELD_REFERRAL_WHERE,
          ...COUNT_ALL,
          _min: { heldAt: true },
        }),
    },
    erasures: {
      count: () => prisma.erasureRequest.count({ where: OPEN_ERASURE_WHERE }),
      detail: () =>
        prisma.erasureRequest.aggregate({
          where: OPEN_ERASURE_WHERE,
          ...COUNT_ALL,
          _min: { requestedAt: true },
        }),
    },
    breaches: {
      count: () => prisma.dataBreach.count({ where: OPEN_BREACH_WHERE }),
      detail: () =>
        prisma.dataBreach.aggregate({
          where: OPEN_BREACH_WHERE,
          ...COUNT_ALL,
          _min: { detectedAt: true },
        }),
    },
  };
}

interface PendingQueue {
  key: QueueKey;
  reads: PrismaPromise<unknown>[];
  settle: (values: unknown[]) => QueueDetail;
}

/** A single-read queue's statement: its aggregate for Home, its count for a badge, or none. */
function singleRead(
  key: SingleReadQueue,
  read: QueueRead,
  detail: boolean,
): PendingQueue | null {
  const { count, detail: detailRead, settleDetail } = read;
  if (detail) {
    const settle = settleDetail ?? settleAggregate;
    return { key, reads: [detailRead()], settle: ([value]) => settle(value) };
  }
  if (count) {
    return { key, reads: [count()], settle: ([value]) => settleCount(value) };
  }
  return null;
}

/** The reads of every queue the viewer holds that go in the one transaction, in queue order. */
function pendingReads(
  viewerId: string,
  now: Date,
  detail: boolean,
  holds: (key: QueueKey) => boolean,
): PendingQueue[] {
  const reads = queueReads(viewerId, now);
  const pending: PendingQueue[] = [];
  for (const key of QUEUE_KEYS) {
    if (!isSingleRead(key) || !holds(key)) continue;
    const queue = singleRead(key, reads[key], detail);
    if (queue) pending.push(queue);
  }
  // The Backlog tab's own counts, one per table, summed; the queues share no oldest column.
  if (holds("systemBacklog")) {
    const backlog = backlogCountReads(now);
    pending.push({
      key: "systemBacklog",
      reads: backlog.reads,
      settle: (values) => ({ count: backlog.total(values), oldestAt: null }),
    });
  }
  return pending;
}

/** Each queue's answer, settled from its own slice of the transaction's values. */
function settleQueues(
  pending: PendingQueue[],
  values: unknown[],
): QueueDetails {
  const queues: QueueDetails = {};
  let read = 0;
  for (const { key, reads: own, settle } of pending) {
    queues[key] = settle(values.slice(read, read + own.length));
    read += own.length;
  }
  return queues;
}

/** Each badge's number: the sum of the queues that feed it. */
function badgeCounts(queues: QueueDetails): BackofficeNavCounts {
  const counts: BackofficeNavCounts = {};
  for (const key of QUEUE_KEYS) {
    const badge = QUEUES[key].badge;
    const queue = queues[key];
    if (badge && queue) counts[badge] = (counts[badge] ?? 0) + queue.count;
  }
  return counts;
}

export async function GET(req: NextRequest) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const params = new URL(req.url).searchParams;
  const tree = params.get("tree") ?? "";
  const cap = isBackofficeTree(tree)
    ? resolveBackofficeCapability(auth.session.user.role, tree)
    : null;
  if (!cap) {
    return NextResponse.json(
      { error: BACKOFFICE_FORBIDDEN_MESSAGE, code: "FORBIDDEN" },
      { status: 403 },
    );
  }
  const detail = params.get("detail") === "1";
  const holds = (key: QueueKey) =>
    QUEUES[key].surfaces.every((surface) => can(cap, surface)) &&
    // The badge call reads only the queues a badge shows.
    (detail || QUEUES[key].badge !== undefined);

  const now = new Date();
  const pending = pendingReads(auth.session.user.id, now, detail, holds);

  const values = pending.length
    ? await prisma.$transaction(pending.flatMap((queue) => queue.reads))
    : [];
  const queues = settleQueues(pending, values);
  // Only the admin console acts on these; the list is filtered in code, so its
  // oldest row comes from the same read.
  if (holds("refunds")) {
    const items = await readRefundNeedsHuman();
    queues.refunds = {
      count: items.length,
      oldestAt: earliest(items.map((item) => item.createdAt)),
    };
  }

  const counts = badgeCounts(queues);

  return NextResponse.json(detail ? { counts, queues } : { counts }, {
    headers: NO_STORE,
  });
}
