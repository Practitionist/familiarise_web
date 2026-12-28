import { formatDistanceStrict } from "date-fns";
import { z } from "zod";

import { responseDeadline } from "@/lib/backoffice/dispute-states";

import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";
import type { BackofficeBadgeKey } from "@/lib/dashboard/backoffice-nav";

/**
 * Every queue the console counts, defined once: who may see its count, the
 * sidebar badge it adds to, and the list it opens. `/api/backoffice/nav-counts`
 * counts each with the predicate that list filters by, and a Home tile links to
 * `path`, so a count and the list behind it are always the same set.
 * Client-safe: no Prisma here.
 */
export const QUEUE_KEYS = [
  "support",
  "supportAtRisk",
  "reports",
  "productReports",
  "expertVerification",
  "orgVerification",
  "blogSubmissions",
  "sessions",
  "refunds",
  "disputes",
  "payouts",
  "heldReferrals",
  "erasures",
  "breaches",
  "systemBacklog",
] as const;
export type QueueKey = (typeof QUEUE_KEYS)[number];

export interface QueueSpec {
  /** The tile's title on Home. */
  label: string;
  /** Every surface the viewer must hold: the list's page and the route it reads. */
  surfaces: readonly BackofficeSurface[];
  /** The sidebar badge this queue adds to; a queue with none shows on Home only. */
  badge?: BackofficeBadgeKey;
  /** The list, relative to the tree, opened on exactly the counted set. */
  path: string;
}

export const QUEUES: Record<QueueKey, QueueSpec> = {
  support: {
    label: "Support",
    surfaces: ["tickets.manage"],
    badge: "support",
    path: "support",
  },
  supportAtRisk: {
    label: "Support deadlines",
    surfaces: ["tickets.manage"],
    path: "support?view=sla-at-risk",
  },
  reports: {
    label: "Reports",
    surfaces: ["moderation.manage"],
    badge: "moderation",
    path: "moderation",
  },
  productReports: {
    label: "Product reports",
    surfaces: ["moderation.manage"],
    badge: "moderation",
    path: "moderation?tab=products",
  },
  expertVerification: {
    label: "Experts to verify",
    surfaces: ["users.verify"],
    badge: "verification",
    path: "verification",
  },
  orgVerification: {
    label: "Organisations to verify",
    surfaces: ["users.verify", "organizations.manage"],
    badge: "verification",
    path: "verification?tab=organizations",
  },
  blogSubmissions: {
    label: "Blog submissions",
    surfaces: ["blog.review"],
    badge: "blogSubmissions",
    path: "blog-submissions",
  },
  sessions: {
    label: "Sessions to decide",
    surfaces: ["appointments.manage", "classSeries.support"],
    path: "appointments?tab=needs-decision",
  },
  refunds: {
    label: "Refunds to finish by hand",
    surfaces: ["refunds.manage"],
    badge: "refunds",
    path: "money/refunds",
  },
  disputes: {
    label: "Open disputes",
    // Counted only for whoever can answer one, so the number can be cleared.
    surfaces: ["disputes.read", "disputes.manage"],
    badge: "disputes",
    // The list's default view is the open set.
    path: "money/disputes",
  },
  payouts: {
    label: "Payouts to approve",
    surfaces: ["payouts.read", "payouts.manage"],
    badge: "payouts",
    path: "money/payouts",
  },
  heldReferrals: {
    label: "Held referrals",
    surfaces: ["referrals.read", "referrals.manage"],
    path: "referral-credits?tab=held",
  },
  erasures: {
    label: "Erasure requests",
    surfaces: ["compliance.manage"],
    badge: "compliance",
    path: "compliance",
  },
  breaches: {
    label: "Breach notices due",
    surfaces: ["compliance.manage"],
    badge: "compliance",
    path: "compliance?tab=breaches",
  },
  // Every row of System health's Backlog tab, across its queues.
  systemBacklog: {
    label: "System backlog",
    surfaces: ["systemJobs.manage"],
    path: "system-jobs?tab=backlog",
  },
};

const BADGE_KEYS = [
  "support",
  "moderation",
  "verification",
  "blogSubmissions",
  "refunds",
  "disputes",
  "payouts",
  "compliance",
] as const satisfies readonly BackofficeBadgeKey[];

const queueDetailSchema = z.object({
  count: z.number().int().nonnegative(),
  /** When the queue's longest-waiting item started waiting; null for an empty queue. */
  oldestAt: z.string().nullable(),
  /** Disputes only: the nearest date a response is due. */
  respondBy: z.string().nullable().optional(),
});
export type QueueDetail = z.infer<typeof queueDetailSchema>;

/** The body of `/api/backoffice/nav-counts`: only the badges and queues the viewer may open; `queues` is present only with `detail=1`. */
export const navCountsSchema = z.object({
  counts: z.partialRecord(z.enum(BADGE_KEYS), z.number().int().nonnegative()),
  queues: z.partialRecord(z.enum(QUEUE_KEYS), queueDetailSchema).optional(),
});
export type NavCounts = z.infer<typeof navCountsSchema>;
export type BackofficeNavCounts = NavCounts["counts"];
export type QueueDetails = NonNullable<NavCounts["queues"]>;

/** The body of `/api/backoffice/refund-room`; `room` is null for a viewer with no limit. Client-safe. */
export const refundRoomSchema = z.object({
  room: z
    .object({
      roomPaise: z.number().int().nonnegative(),
      rollingPaise: z.number().int().positive(),
      perPaymentPaise: z.number().int().positive(),
    })
    .nullable(),
});

// Home's "Needs you" list words and orders what the counts above found.

/** The system backlog is not a decision waiting on anyone; Home shows it beside the list. */
type NeedKey = Exclude<QueueKey, "systemBacklog">;

export interface HomeNeed {
  key: NeedKey;
  count: number;
  title: string;
  detail: string | null;
  badge: { label: string; tone: "critical" | "warning" } | null;
  /** The list, relative to the tree. */
  path: string;
}

/** The row's title for one item and for several. */
const TITLES: Record<NeedKey, [string, string]> = {
  support: [
    "Support case waits for our reply",
    "Support cases wait for our reply",
  ],
  supportAtRisk: [
    "Support case is near or past a deadline",
    "Support cases are near or past a deadline",
  ],
  reports: ["Report to look at", "Reports to look at"],
  productReports: ["Reported product", "Reported products"],
  expertVerification: ["Expert to verify", "Experts to verify"],
  orgVerification: ["Organisation to verify", "Organisations to verify"],
  blogSubmissions: ["Blog article to read", "Blog articles to read"],
  sessions: ["Session needs a decision", "Sessions need a decision"],
  refunds: [
    "Refund the system couldn’t finish",
    "Refunds the system couldn’t finish",
  ],
  disputes: ["Open dispute", "Open disputes"],
  payouts: ["Payout to approve", "Payouts to approve"],
  heldReferrals: ["Referral held for a check", "Referrals held for a check"],
  erasures: ["Request to be erased", "Requests to be erased"],
  breaches: [
    "Privacy breach has a notice to send",
    "Privacy breaches have a notice to send",
  ],
};

const waited = (oldestAt: string | null, now: number) =>
  oldestAt
    ? `The oldest has waited ${formatDistanceStrict(new Date(oldestAt), now)}`
    : null;

interface Worded {
  detail: string | null;
  badge: HomeNeed["badge"];
  /** Lower comes first. */
  rank: number;
}

const PAST_DEADLINE = 0;
const HAS_DEADLINE = 1;
const WAITING = 2;

function word(key: NeedKey, queue: QueueDetail, now: number): Worded {
  const detail = waited(queue.oldestAt, now);
  if (key === "supportAtRisk") {
    return {
      detail,
      badge: { label: "Deadline", tone: "critical" },
      rank: PAST_DEADLINE,
    };
  }
  if (key === "breaches") return { detail, badge: null, rank: HAS_DEADLINE };
  const due = responseDeadline(queue.respondBy, now);
  if (due?.overdue) {
    return {
      detail,
      badge: { label: due.text, tone: "critical" },
      rank: PAST_DEADLINE,
    };
  }
  if (due?.dueSoon) {
    return {
      detail,
      badge: { label: `Evidence: ${due.text}`, tone: "warning" },
      rank: HAS_DEADLINE,
    };
  }
  return { detail, badge: null, rank: WAITING };
}

const since = (oldestAt: string | null) =>
  oldestAt ? new Date(oldestAt).getTime() : Number.MAX_SAFE_INTEGER;

/** The queues that hold work: past a deadline, then bound to one, then longest waiting. */
export function homeNeeds(queues: QueueDetails, now: number): HomeNeed[] {
  return QUEUE_KEYS.flatMap((key) => {
    const queue = queues[key];
    if (key === "systemBacklog" || !queue || queue.count === 0) return [];
    const { detail, badge, rank } = word(key, queue, now);
    const [one, many] = TITLES[key];
    const need: HomeNeed = {
      key,
      count: queue.count,
      title: queue.count === 1 ? one : many,
      detail,
      badge,
      path: QUEUES[key].path,
    };
    return [{ need, rank, at: since(queue.oldestAt) }];
  })
    .sort((a, b) => a.rank - b.rank || a.at - b.at)
    .map((row) => row.need);
}
