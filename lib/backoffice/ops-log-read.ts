import type { Prisma } from "@prisma/client";

import { withoutOldAddress } from "@/lib/auth/company-address-record";
import prisma from "@/lib/prisma";
import { istDayStart } from "@/lib/compliance/ist-period";
import { renderMemo } from "@/lib/render-memo";
import { sumCountedRefunds } from "@/lib/support/money-policy";
import {
  DIRECT_REFUND_ACTIONS,
  SESSION_REFUND_ACTIONS,
} from "@/lib/support/staff-refund-limits";
import { NO_ROW_ID, searchId } from "@/schemas/common/id";
import {
  isDateOnly,
  type OpsLogFilters,
  type OpsLogPreset,
} from "@/schemas/ops-log";
import { CSV_EXPORT_ROW_CAP } from "./csv-export";
import type {
  OpsLogFilterOptions,
  OpsLogPage,
  OpsLogRow,
} from "./ops-log-types";
import { resolveTargets, targetKey } from "./target-refs";

export const OPS_LOG_PAGE_SIZE = 50;

// India has no daylight saving, so the next IST midnight is always 24 hours on.
const DAY_MS = 24 * 60 * 60 * 1000;

interface OpsLogViewer {
  userId: string;
  role: string;
}

/** UTC midnight of a date falls at 05:30 IST on that same date, so it names the India day. */
const dayStart = (day: string): Date => istDayStart(new Date(day));

/** A day-only `since` starts at 00:00 IST and a day-only `until` runs to the end of that India day. */
function createdAtWhere(
  filters: OpsLogFilters,
): Prisma.DateTimeFilter | undefined {
  const { since, until } = filters;
  if (!since && !until) return undefined;
  const range: Prisma.DateTimeFilter = {};
  if (since) range.gte = isDateOnly(since) ? dayStart(since) : new Date(since);
  if (until && isDateOnly(until)) {
    range.lt = new Date(dayStart(until).getTime() + DAY_MS);
  } else if (until) {
    range.lte = new Date(until);
  }
  return range;
}

const PRESET_WHERE: Record<OpsLogPreset, Prisma.OpsActionLogWhereInput> = {
  "staff-refunds": {
    actorRole: "STAFF",
    OR: [
      { action: { in: [...DIRECT_REFUND_ACTIONS] } },
      // Most session decisions refund nobody; only one that reserved a refund is listed.
      {
        action: { in: [...SESSION_REFUND_ACTIONS] },
        after: { path: ["reservedPaise"], gt: 0 },
      },
    ],
  },
};

/**
 * The log's `where` for one viewer, shared by a page and its CSV export. A
 * STAFF viewer reads only their own rows whatever filter they send; an ADMIN
 * reads every row.
 */
export function opsLogWhere(
  viewer: OpsLogViewer,
  f: OpsLogFilters,
): Prisma.OpsActionLogWhereInput {
  // The typed operator filter is text: anything that is not an id names no operator.
  const actorUserId =
    viewer.role === "ADMIN"
      ? f.actorUserId && (searchId(f.actorUserId) ?? NO_ROW_ID)
      : viewer.userId;
  const createdAt = createdAtWhere(f);
  return {
    ...(actorUserId ? { actorUserId } : {}),
    ...(f.surface ? { surface: f.surface } : {}),
    ...(f.targetKind ? { targetKind: f.targetKind } : {}),
    ...(f.targetId ? { targetId: f.targetId } : {}),
    ...(f.action ? { action: f.action } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(f.preset ? { AND: [PRESET_WHERE[f.preset]] } : {}),
  };
}

/** The one joined read behind a page and its CSV export, newest first. */
const readRows = (
  where: Prisma.OpsActionLogWhereInput,
  range: { skip?: number; take: number },
) =>
  prisma.opsActionLog.findMany({
    relationLoadStrategy: "join",
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...range,
    include: { actor: { select: { name: true } } },
  });

/** Rows with what each target names: the person and the booking behind its id. */
async function withTargets(
  rows: Awaited<ReturnType<typeof readRows>>,
): Promise<OpsLogRow[]> {
  const targets = await resolveTargets(
    rows.map((r) => ({ kind: r.targetKind, id: r.targetId })),
  );
  return rows.map((r) => ({
    id: r.id,
    createdAt: r.createdAt.toISOString(),
    actorUserId: r.actorUserId,
    actorName: r.actor?.name ?? null,
    actorRole: r.actorRole,
    surface: r.surface,
    action: r.action,
    targetKind: r.targetKind,
    targetId: r.targetId,
    target: targets.get(targetKey(r.targetKind, r.targetId)) ?? null,
    reason: r.reason,
    before: r.before,
    after: withoutOldAddress(r.after),
  }));
}

/** Staff refunds added up for one page header; more than this in the chosen days shows the count alone. */
const REFUND_SUM_ROWS = 2_000;

/** What the filtered staff refunds moved or hold reserved, by the same count as the staff limit. */
async function staffRefundPaise(
  filters: OpsLogFilters,
  where: Prisma.OpsActionLogWhereInput,
): Promise<number | null> {
  if (filters.preset !== "staff-refunds") return null;
  const rows = await prisma.opsActionLog.findMany({
    where,
    take: REFUND_SUM_ROWS + 1,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { action: true, targetId: true, after: true },
  });
  return rows.length > REFUND_SUM_ROWS
    ? null
    : sumCountedRefunds(rows).totalPaise;
}

/** One page of the audit log, newest first, scoped to what the viewer may read. */
export async function readOpsLog(args: {
  viewer: OpsLogViewer;
  filters: OpsLogFilters;
  page: number;
}): Promise<OpsLogPage> {
  const where = opsLogWhere(args.viewer, args.filters);
  const page = Math.max(1, Math.floor(args.page) || 1);
  const [rows, total, refundPaise] = await Promise.all([
    readRows(where, {
      skip: (page - 1) * OPS_LOG_PAGE_SIZE,
      take: OPS_LOG_PAGE_SIZE,
    }),
    prisma.opsActionLog.count({ where }),
    staffRefundPaise(args.filters, where),
  ]);
  return {
    rows: await withTargets(rows),
    total,
    refundPaise,
    page,
    pageSize: OPS_LOG_PAGE_SIZE,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * The whole filtered log under the same scoping, for a CSV export: one row
 * past the cap, so the export can say it is incomplete.
 */
export async function exportOpsLog(args: {
  viewer: OpsLogViewer;
  filters: OpsLogFilters;
}): Promise<OpsLogRow[]> {
  return withTargets(
    await readRows(opsLogWhere(args.viewer, args.filters), {
      take: CSV_EXPORT_ROW_CAP + 1,
    }),
  );
}

const byText = (a: string, b: string) => a.localeCompare(b);

/**
 * The actions and record kinds the viewer's rows hold, for the filter
 * selects: one grouped statement, read once per render.
 */
export const readOpsLogFilterOptions = renderMemo(
  async (userId: string, role: string): Promise<OpsLogFilterOptions> => {
    const groups = await prisma.opsActionLog.groupBy({
      by: ["action", "targetKind"],
      where: opsLogWhere({ userId, role }, {}),
    });
    return {
      actions: [...new Set(groups.map((g) => g.action))].sort(byText),
      targetKinds: [...new Set(groups.map((g) => g.targetKind))].sort(byText),
    };
  },
);
