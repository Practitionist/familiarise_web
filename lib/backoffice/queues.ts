import { z } from "zod";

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
    label: "Organizations to verify",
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
    surfaces: ["disputes.read"],
    badge: "disputes",
    // The list's default view is the open set.
    path: "money/disputes",
  },
  payouts: {
    label: "Payouts to approve",
    surfaces: ["payouts.read"],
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
