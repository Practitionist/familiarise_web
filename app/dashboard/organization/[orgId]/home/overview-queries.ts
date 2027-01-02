/**
 * The Overview's browser reads. Each answer is parsed here, so a shape the
 * route stops sending fails loudly instead of showing a blank figure.
 */
import { z } from "zod";

import type { OrgAnalyticsPayload } from "@/lib/data/org-analytics";

async function getJson<T>(url: string, schema: z.ZodType<T>): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Request failed: ${res.status}`);
  return schema.parse(await res.json());
}

const api = (orgId: string, path: string) =>
  `/api/organizations/${orgId}/${path}`;

export async function fetchAnalytics(
  orgId: string,
): Promise<OrgAnalyticsPayload> {
  const res = await fetch(api(orgId, "analytics"));
  if (!res.ok) throw new Error("Failed to load analytics");
  return res.json();
}

const activity = z.object({
  data: z.array(
    z.object({
      id: z.string().optional(),
      description: z.string(),
      createdAt: z.string(),
    }),
  ),
});

export interface ChangeRow {
  description: string;
  createdAt: string;
}

export const fetchActivity = async (
  orgId: string,
): Promise<{ activity: ChangeRow[] }> => ({
  activity: (await getJson(api(orgId, "activity?limit=4"), activity)).data,
});

const audit = z.object({
  rows: z.array(z.object({ description: z.string(), createdAt: z.string() })),
});

/** For a viewer without the activity feed: the rows their role reads in the log. */
export const fetchAuditRows = async (orgId: string): Promise<ChangeRow[]> =>
  (await getJson(api(orgId, "audit?limit=4"), audit)).rows;

const cycle = z.enum(["MONTHLY", "QUARTERLY", "ANNUAL"]);
const programs = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      type: z.string(),
      status: z.string(),
      licensedSeatConfig: z
        .object({ cycle, coveredEngagementsPerCycle: z.number().nullable() })
        .nullable(),
      creditPoolConfig: z
        .object({ cycle, creditBudgetPaise: z.number() })
        .nullable(),
      utilization: z.object({
        activeAssignments: z.number(),
        engagementsUsed: z.number(),
        extra: z.number().default(0),
        consumedPaise: z.number(),
      }),
    }),
  ),
});
export type OverviewProgram = z.infer<typeof programs>["data"][number];

export const fetchPrograms = async (orgId: string) =>
  (await getJson(api(orgId, "programs"), programs)).data;

const invoices = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      invoiceNumber: z.string(),
      totalPaise: z.number(),
      outstandingPaise: z.number(),
      status: z.enum([
        "DRAFT",
        "ISSUED",
        "PAID",
        "OVERDUE",
        "VOID",
        "CANCELLED",
      ]),
      settledByCreditNote: z.boolean().default(false),
      dueDate: z.string().nullable(),
      paidAt: z.string().nullable(),
    }),
  ),
  meta: z.object({ total: z.number() }),
});
export type OverviewInvoice = z.infer<typeof invoices>["data"][number];

/** The late invoices: how many, and the one that has been late longest. */
export async function fetchLateInvoices(orgId: string) {
  const { data, meta } = await getJson(
    api(orgId, "billing-account/invoices?status=OVERDUE&perPage=100"),
    invoices,
  );
  const [oldest] = data
    .flatMap((i) => (i.dueDate ? [{ ...i, dueDate: i.dueDate }] : []))
    .sort((a, b) => Date.parse(a.dueDate) - Date.parse(b.dueDate));
  return {
    count: meta.total,
    oldest: oldest
      ? {
          id: oldest.id,
          number: oldest.invoiceNumber,
          duePaise: oldest.outstandingPaise,
          dueDate: oldest.dueDate,
        }
      : null,
  };
}

export const fetchLatestInvoices = async (orgId: string) =>
  (await getJson(api(orgId, "billing-account/invoices?perPage=2"), invoices))
    .data;

const payouts = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      amountPaise: z.number(),
      periodStart: z.string(),
      periodEnd: z.string(),
      platformApprovalRequiredAt: z.string().nullish(),
    }),
  ),
  pagination: z.object({ hasMore: z.boolean() }),
  stats: z.object({
    totalPaidPaise: z.number(),
    pendingPaise: z.number(),
    counts: z.record(z.string(), z.number()),
  }),
});

/** Payout totals, and the payouts this organisation has yet to approve. */
export async function fetchPayouts(orgId: string) {
  const page = (offset: number) =>
    getJson(
      api(orgId, `payouts?status=PENDING&limit=100&offset=${offset}`),
      payouts,
    );
  let last = await page(0);
  const { stats } = last;
  const data = [...last.data];
  // Every page: an older payout can be the one still waiting.
  while (last.pagination.hasMore) {
    last = await page(data.length);
    data.push(...last.data);
  }
  // One stamped for Familiarise's co-approval has had the organisation's.
  const waiting = data.filter((p) => !p.platformApprovalRequiredAt);
  const [first] = waiting;
  return {
    stats,
    awaiting: first
      ? {
          count: waiting.length,
          amountPaise: waiting.reduce((sum, p) => sum + p.amountPaise, 0),
          periodStart: first.periodStart,
          periodEnd: first.periodEnd,
          payoutId: waiting.length === 1 ? first.id : null,
        }
      : null,
  };
}

const evidence = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      dueAt: z.string(),
      respondedAt: z.string().nullable(),
      cancelledAt: z.string().nullable(),
      caseClosed: z.boolean(),
    }),
  ),
});
export type EvidenceRow = z.infer<typeof evidence>["data"][number];

export const fetchEvidence = async (orgId: string) =>
  (
    await getJson(
      `/api/support/evidence?organizationId=${encodeURIComponent(orgId)}`,
      evidence,
    )
  ).data;

const threads = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      category: z.string().nullable(),
      status: z.string(),
      appointment: z.object({
        appointmentType: z.string().nullish(),
        startsAt: z.string().nullable(),
        planTitle: z.string().nullable(),
      }),
    }),
  ),
  pagination: z.object({ total: z.number() }),
});

export const fetchThreads = (orgId: string, query: string) =>
  getJson(api(orgId, `support-threads?${query}`), threads);

const earnings = z.object({
  totals: z.object({ available: z.number(), pending: z.number() }),
});

export const fetchOwnEarnings = async (orgId: string) =>
  (
    await getJson(
      `/api/expert/earnings?orgScope=${encodeURIComponent(orgId)}&limit=1`,
      earnings,
    )
  ).totals;
