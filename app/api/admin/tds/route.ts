import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import prisma from "@/lib/prisma";
import type { Session } from "@/lib/auth";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { ENABLE_TDS_ADMIN_VIEW } from "@/lib/feature-flags";
import {
  opsActorOf,
  recordCsvExport,
  withOpsAction,
} from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import {
  getTDSSummary,
  getIndianFinancialYear,
} from "@/lib/payments/tax/tds-service";
import { istFilingDate } from "@/lib/compliance/ist-period";
import {
  CSV_EXPORT_TRUNCATED_HEADER,
  csvExportResponse,
} from "@/lib/backoffice/csv-export";
import {
  MAX_PAGE_SIZE,
  pageNumberSchema,
  pageSizeSchema,
} from "@/lib/backoffice/list-paging";
import { refuseListExport } from "@/lib/backoffice/list-export-gate";
import { TDS_QUARTER_CSV_COLUMNS } from "@/lib/backoffice/tds-display";
import {
  readDueQuarters,
  readTdsQuarter,
  readTdsReturnCoverage,
} from "@/lib/backoffice/tds-quarter";
import { tdsFilingShape, tdsQuarterSchema } from "@/lib/backoffice/tds-schemas";
import { searchId } from "@/schemas/common/id";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

function notFoundIfGated() {
  if (!ENABLE_TDS_ADMIN_VIEW) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return null;
}

function deducteeKey(row: {
  expertProfileId: string | null;
  organizationId: string | null;
}): string {
  if (row.expertProfileId) return `expert:${row.expertProfileId}`;
  if (row.organizationId) return `org:${row.organizationId}`;
  return "unknown";
}

/** The experts view pages on the server; its filters run before the page is cut. */
const ExpertsQuerySchema = z.object({
  page: pageNumberSchema,
  pageSize: z.coerce
    .number()
    .int()
    .positive()
    .catch(25)
    .transform((n) => Math.min(n, MAX_PAGE_SIZE)),
  filing: z.enum(["ALL", "FILED", "PENDING"]).catch("ALL"),
  q: z.string().trim().max(200).optional(),
});

/**
 * One page of deductees for a financial year. The groupings are one row per
 * deductee; names and PAN digits are read for the page only.
 */
async function readExpertsPage(
  fy: string,
  query: z.infer<typeof ExpertsQuerySchema>,
  showPii: boolean,
) {
  const [deducteeGroups, unfiledGroups] = await Promise.all([
    prisma.tDSRecord.groupBy({
      by: ["expertProfileId", "organizationId"],
      where: { financialYear: fy },
      _sum: { tdsAmountPaise: true },
      _max: { cumulativeAmountCreditedPaise: true },
      _count: true,
    }),
    prisma.tDSRecord.groupBy({
      by: ["expertProfileId", "organizationId"],
      where: { financialYear: fy, isReportedInForm26Q: false },
      _count: true,
    }),
  ]);
  const unfiledByKey = new Map(
    unfiledGroups.map((g) => [deducteeKey(g), g._count]),
  );
  const allProfileIds = deducteeGroups.flatMap((g) =>
    g.expertProfileId ? [g.expertProfileId] : [],
  );
  const allOrgIds = deducteeGroups.flatMap((g) =>
    g.organizationId ? [g.organizationId] : [],
  );

  let matched: Set<string> | null = null;
  if (query.q) {
    const contains = { contains: query.q, mode: "insensitive" as const };
    const id = searchId(query.q);
    const [profileHits, orgHits] = await Promise.all([
      allProfileIds.length
        ? prisma.expertProfile.findMany({
            relationLoadStrategy: "join",
            where: {
              id: { in: allProfileIds },
              OR: [
                ...(id ? [{ id }] : []),
                { user: { name: contains } },
                ...(showPii ? [{ user: { email: contains } }] : []),
                { taxInfo: { panLast4: contains } },
              ],
            },
            select: { id: true },
          })
        : [],
      allOrgIds.length
        ? prisma.organization.findMany({
            relationLoadStrategy: "join",
            where: {
              id: { in: allOrgIds },
              OR: [{ name: contains }, { taxInfo: { legalName: contains } }],
            },
            select: { id: true },
          })
        : [],
    ]);
    matched = new Set([
      ...profileHits.map((p) => `expert:${p.id}`),
      ...orgHits.map((o) => `org:${o.id}`),
    ]);
  }

  const rows = deducteeGroups
    .map((g) => ({ g, key: deducteeKey(g) }))
    .filter(({ key }) => {
      const allFiled = (unfiledByKey.get(key) ?? 0) === 0;
      if (query.filing === "FILED" && !allFiled) return false;
      if (query.filing === "PENDING" && allFiled) return false;
      return matched === null || matched.has(key);
    })
    // Largest withholding first; the key breaks ties so a page is stable.
    .sort(
      (a, b) =>
        Number(b.g._sum.tdsAmountPaise ?? 0) -
          Number(a.g._sum.tdsAmountPaise ?? 0) ||
        (a.key < b.key ? -1 : Number(a.key > b.key)),
    );
  const pageRows = rows.slice(
    (query.page - 1) * query.pageSize,
    query.page * query.pageSize,
  );
  const profileIds = pageRows.flatMap(({ g }) =>
    g.expertProfileId ? [g.expertProfileId] : [],
  );
  const orgIds = pageRows.flatMap(({ g }) =>
    g.organizationId ? [g.organizationId] : [],
  );
  const [profiles, orgs] = await Promise.all([
    profileIds.length > 0
      ? prisma.expertProfile.findMany({
          relationLoadStrategy: "join",
          where: { id: { in: profileIds } },
          select: {
            id: true,
            userId: true,
            user: { select: { id: true, name: true, email: true } },
            taxInfo: { select: { panLast4: true, isPanVerified: true } },
          },
        })
      : [],
    orgIds.length > 0
      ? prisma.organization.findMany({
          relationLoadStrategy: "join",
          where: { id: { in: orgIds } },
          select: {
            id: true,
            name: true,
            taxInfo: { select: { legalName: true } },
          },
        })
      : [],
  ]);
  const profileById = new Map(profiles.map((p) => [p.id, p]));
  const orgById = new Map(orgs.map((o) => [o.id, o]));

  return {
    financialYear: fy,
    experts: pageRows.map(({ g, key }) => {
      const profile = g.expertProfileId
        ? profileById.get(g.expertProfileId)
        : undefined;
      const org = g.organizationId ? orgById.get(g.organizationId) : undefined;
      return {
        deducteeKey: key,
        deducteeType: g.expertProfileId ? "EXPERT" : "ORGANIZATION",
        expertProfileId: g.expertProfileId,
        organizationId: g.organizationId,
        userId: profile?.userId ?? null,
        expertName:
          profile?.user.name ?? org?.taxInfo?.legalName ?? org?.name ?? null,
        expertEmail: showPii ? (profile?.user.email ?? null) : null,
        panLast4: profile?.taxInfo?.panLast4 ?? null,
        isPanVerified: profile?.taxInfo?.isPanVerified ?? false,
        totalCredited: Number(g._max.cumulativeAmountCreditedPaise ?? 0),
        totalTDS: Number(g._sum.tdsAmountPaise ?? 0),
        recordCount: g._count,
        allFiled: (unfiledByKey.get(key) ?? 0) === 0,
      };
    }),
    total: rows.length,
    deducteeCount: deducteeGroups.length,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/** One quarter's deductees: a page of them, or with `format=csv` every one the search matches. */
const QuarterQuerySchema = z.object({
  quarter: tdsQuarterSchema,
  page: pageNumberSchema,
  pageSize: pageSizeSchema(20),
  q: z.string().trim().max(200).optional(),
  format: z.enum(["csv"]).optional(),
});

async function quarterView(
  fy: string,
  searchParams: URLSearchParams,
  showPii: boolean,
  session: Session,
) {
  const query = QuarterQuerySchema.safeParse({
    quarter: searchParams.get("quarter") ?? undefined,
    page: searchParams.get("page") ?? undefined,
    pageSize: searchParams.get("pageSize") ?? undefined,
    q: searchParams.get("q") || undefined,
    format: searchParams.get("format") || undefined,
  });
  if (!query.success) {
    return NextResponse.json(
      { error: "Invalid query parameters", details: query.error.issues },
      { status: 400 },
    );
  }
  const { quarter, page, pageSize, q, format } = query.data;
  if (format === "csv") {
    const refused = refuseListExport(session);
    if (refused) return refused;
  }
  const { rows, cappedDeductees } = await readTdsQuarter({
    financialYear: fy,
    quarter,
    q,
    showEmail: showPii,
  });
  if (format === "csv") {
    const truncated = cappedDeductees !== null;
    await recordCsvExport({
      actor: opsActorOf(session),
      surface: "tds.read",
      list: "tds",
      filters: { financialYear: fy, quarter, searchApplied: Boolean(q) },
      rowsRead: rows.length,
      truncated,
    });
    const file = csvExportResponse(
      `tds-${fy}-q${quarter}`,
      rows,
      TDS_QUARTER_CSV_COLUMNS,
    );
    // The read stops at its cap before the rows are counted, so the file cannot tell by its length.
    if (truncated) file.headers.set(CSV_EXPORT_TRUNCATED_HEADER, "1");
    return file;
  }
  return NextResponse.json(
    withAmountCurrency({
      financialYear: fy,
      quarter,
      rows: rows.slice((page - 1) * pageSize, page * pageSize),
      total: rows.length,
      page,
      pageSize,
      cappedDeductees,
    }),
  );
}

/** The return export a filing of the quarter is recorded for. */
async function exportView(fy: string, searchParams: URLSearchParams) {
  const quarter = tdsQuarterSchema.safeParse(searchParams.get("quarter"));
  if (!quarter.success) {
    return NextResponse.json(
      { error: "Invalid query parameters", details: quarter.error.issues },
      { status: 400 },
    );
  }
  const coverage = await readTdsReturnCoverage(fy, quarter.data);
  return NextResponse.json({
    export: coverage && {
      exportedAt: coverage.exportedAt,
      recordCount: coverage.recordIds.length,
    },
  });
}

export async function GET(req: NextRequest) {
  const gated = notFoundIfGated();
  if (gated) return gated;

  try {
    const auth = await requireBackofficeSurface("tds.read");
    if (auth.error) return auth.error;
    const session = auth.session;
    const showPii = session.user.role === "ADMIN";

    const { searchParams } = new URL(req.url);
    const fy = searchParams.get("fy") || getIndianFinancialYear();
    const view = searchParams.get("view") || "summary";

    if (!/^\d{4}-\d{2}$/.test(fy)) {
      return NextResponse.json(
        { error: "Invalid financialYear format. Expected e.g. '2026-27'" },
        { status: 400 },
      );
    }

    if (view === "experts") {
      const expertsQuery = ExpertsQuerySchema.safeParse({
        page: searchParams.get("page") ?? undefined,
        pageSize: searchParams.get("pageSize") ?? undefined,
        filing: searchParams.get("filing") ?? undefined,
        q: searchParams.get("q") ?? undefined,
      });
      if (!expertsQuery.success) {
        return NextResponse.json(
          {
            error: "Invalid query parameters",
            details: expertsQuery.error.issues,
          },
          { status: 400 },
        );
      }
      return NextResponse.json(
        await readExpertsPage(fy, expertsQuery.data, showPii),
      );
    }

    if (view === "quarter") {
      return await quarterView(fy, searchParams, showPii, session);
    }

    if (view === "export") return await exportView(fy, searchParams);

    // Closed quarters of any year with no filing recorded, oldest first.
    if (view === "due") {
      return NextResponse.json(
        withAmountCurrency({ quarters: await readDueQuarters() }),
      );
    }

    if (view === "form26q") {
      if (session.user.role !== "ADMIN") {
        return NextResponse.json(
          { error: "Forbidden — Admin only for PAN access" },
          { status: 403 },
        );
      }

      const records = await prisma.tDSRecord.findMany({
        relationLoadStrategy: "join",
        where: { financialYear: fy, isReportedInForm26Q: false },
        include: {
          expertProfile: {
            select: {
              id: true,
              taxInfo: true,
              user: { select: { name: true } },
            },
          },
          organization: {
            select: {
              id: true,
              name: true,
              taxInfo: {
                select: { legalName: true, panEncrypted: true },
              },
            },
          },
        },
      });

      const { decryptPAN } = await import("@/lib/payments/tax/pan-crypto");
      const form26qData = records.map((r) => ({
        id: r.id,
        deducteeType: r.expertProfileId ? "EXPERT" : "ORGANIZATION",
        expertProfileId: r.expertProfileId,
        organizationId: r.organizationId,
        deducteeName:
          r.expertProfile?.user?.name ??
          r.organization?.taxInfo?.legalName ??
          r.organization?.name ??
          null,
        financialYear: r.financialYear,
        quarter: r.quarter,
        tdsAmountPaise: r.tdsAmountPaise,
        tdsRatePercent: r.tdsRateBps / 100,
        cumulativeAmountCreditedPaise: r.cumulativeAmountCreditedPaise,
        isReversal: r.isReversal,
        expertPAN: r.expertProfile?.taxInfo?.panEncrypted
          ? decryptPAN(Buffer.from(r.expertProfile.taxInfo.panEncrypted))
          : null,
        organizationPAN: r.organization?.taxInfo?.panEncrypted
          ? decryptPAN(Buffer.from(r.organization.taxInfo.panEncrypted))
          : null,
        createdAt: r.createdAt,
      }));

      return NextResponse.json(
        withAmountCurrency({ financialYear: fy, records: form26qData }),
      );
    }

    const [summary, deducteeQuarterGroups, unfiledQuarterGroups] =
      await Promise.all([
        getTDSSummary(fy),
        prisma.tDSRecord.groupBy({
          by: ["quarter", "expertProfileId", "organizationId"],
          where: { financialYear: fy },
          _sum: { tdsAmountPaise: true },
          _max: { cumulativeAmountCreditedPaise: true },
          _count: true,
        }),
        prisma.tDSRecord.groupBy({
          by: ["quarter"],
          where: { financialYear: fy, isReportedInForm26Q: false },
          _count: true,
        }),
      ]);

    const unfiledByQuarter = new Map(
      unfiledQuarterGroups.map((g) => [g.quarter, g._count]),
    );

    const maxPrevByDeductee = new Map<string, number>();
    const quarters = [1, 2, 3, 4].map((q) => {
      const groupsForQ = deducteeQuarterGroups.filter((g) => g.quarter === q);
      let quarterCredited = 0;
      for (const g of groupsForQ) {
        const key = g.expertProfileId ?? g.organizationId ?? "platform";
        const prevMax = maxPrevByDeductee.get(key) ?? 0;
        const currMax = Number(g._max.cumulativeAmountCreditedPaise ?? 0);
        const delta = Math.max(0, currMax - prevMax);
        quarterCredited += delta;
        if (currMax > prevMax) {
          maxPrevByDeductee.set(key, currMax);
        }
      }
      return {
        financialYear: fy,
        quarter: q,
        totalExperts: groupsForQ.length,
        totalAmountCredited: quarterCredited,
        totalTDSDeducted: groupsForQ.reduce(
          (sum, g) => sum + Number(g._sum.tdsAmountPaise ?? 0),
          0,
        ),
        totalRecords: groupsForQ.reduce((sum, g) => sum + g._count, 0),
        unfiledRecords: unfiledByQuarter.get(q) ?? 0,
      };
    });

    return NextResponse.json({
      ...summary,
      quarters,
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "admin" } },
    );
    return NextResponse.json(
      { error: "Failed to fetch TDS data" },
      { status: 500 },
    );
  }
}

type FilingBody = z.infer<z.ZodObject<typeof tdsFilingShape>>;

const marksFiled = (body: FilingBody) =>
  body.isReportedInForm26Q ?? Boolean(body.ackNumber);

/** The records the filed export holds. Refuses a filing that names no export, or one that is no longer the quarter's. */
async function filedRecordIds(body: FilingBody): Promise<string[]> {
  if (!body.exportedAt) {
    throw new OpsRefusal(
      "EXPORT_REQUIRED",
      "Name the return export that was filed.",
      400,
    );
  }
  const coverage = await readTdsReturnCoverage(
    body.financialYear,
    body.quarter,
  );
  if (!coverage) {
    throw new OpsRefusal(
      "EXPORT_MISSING",
      "This quarter has no return export yet. Run the TDS return draft job, file its CSV, then record the filing.",
    );
  }
  if (coverage.exportedAt !== body.exportedAt) {
    throw new OpsRefusal(
      "EXPORT_REPLACED",
      "A newer return export replaced this one. Reload, check which CSV was filed, then record the filing.",
    );
  }
  return coverage.recordIds;
}

function requireFilingAdmin(role: string): void {
  if (role !== "ADMIN") {
    throw new OpsRefusal(
      "FORBIDDEN",
      "Only administrators can record TDS filings",
      403,
    );
  }
  if (!ENABLE_TDS_ADMIN_VIEW) {
    throw new OpsRefusal("NOT_FOUND", "Not found", 404);
  }
}

/** Each request's export, read from storage in the precheck so that no transaction waits on it. */
const exportedIds = new WeakMap<FilingBody, string[]>();

export const POST = withOpsAction(
  "tds.read",
  "tds.filing.record",
  tdsFilingShape,
  {
    mode: "tx",
    run: async (tx, { body }) => {
      const {
        financialYear,
        quarter,
        recordId,
        filingDate,
        challanNumber,
        bsrCode,
        ackNumber,
        certificateNumber,
      } = body;

      const markFiled = marksFiled(body);

      let effectiveFilingDate: Date | null = null;
      if (filingDate) {
        // The calendar day the return was filed, today or earlier in India.
        const parsedDate = istFilingDate(filingDate, new Date());
        if (!parsedDate) {
          throw new OpsRefusal(
            "INVALID_FILING_DATE",
            "Filing date must be a real date (YYYY-MM-DD), today or earlier in India time.",
            400,
          );
        }
        effectiveFilingDate = parsedDate;
      } else if (markFiled) {
        throw new OpsRefusal(
          "MISSING_FILING_DATE",
          "Statutory filing date is required when marking Form 26Q (Form 140) as filed.",
          400,
        );
      }

      const formattedChallan =
        bsrCode && challanNumber
          ? `${bsrCode}/${challanNumber}`
          : challanNumber || bsrCode || undefined;

      const unfiledBefore = await tx.tDSRecord.count({
        where: { financialYear, quarter, isReportedInForm26Q: false },
      });

      let recordsUpdated = 0;
      let notCovered = 0;

      if (recordId) {
        const rowPatch: {
          challanNumber?: string;
          ackNumber?: string;
          certificateNumber?: string;
          isReportedInForm26Q?: boolean;
          form26QFilingDate?: Date;
        } = {};
        if (formattedChallan) rowPatch.challanNumber = formattedChallan;
        if (ackNumber) rowPatch.ackNumber = ackNumber;
        if (certificateNumber) rowPatch.certificateNumber = certificateNumber;
        if (markFiled && effectiveFilingDate) {
          rowPatch.isReportedInForm26Q = true;
          rowPatch.form26QFilingDate = effectiveFilingDate;
        }
        const res = await tx.tDSRecord.updateMany({
          where: { id: recordId, financialYear, quarter },
          data: rowPatch,
        });
        recordsUpdated = res.count;
      } else if (markFiled && effectiveFilingDate) {
        const res = await tx.tDSRecord.updateMany({
          where: {
            id: { in: exportedIds.get(body) ?? [] },
            financialYear,
            quarter,
            isReportedInForm26Q: false,
          },
          data: {
            isReportedInForm26Q: true,
            form26QFilingDate: effectiveFilingDate,
            ...(ackNumber ? { ackNumber } : {}),
          },
        });
        recordsUpdated = res.count;
        // Read after the update, so records a filing made at the same time are not counted.
        notCovered = await tx.tDSRecord.count({
          where: { financialYear, quarter, isReportedInForm26Q: false },
        });
      }

      return {
        target: { kind: "TDSQuarter", id: `${financialYear}-Q${quarter}` },
        status: 200,
        response: {
          message:
            `Updated ${recordsUpdated} TDS record(s) for ${financialYear} Q${quarter}` +
            (notCovered > 0
              ? `. ${notCovered} record(s) are not in that export and stay due.`
              : ""),
          financialYear,
          quarter,
          recordsUpdated,
          challanNumber: recordId ? (formattedChallan ?? null) : null,
          bsrCode: recordId ? (bsrCode ?? null) : null,
          ackNumber: ackNumber ?? null,
          certificateNumber: recordId ? (certificateNumber ?? null) : null,
          isReportedInForm26Q: markFiled,
        },
        before: { unfiledRecords: unfiledBefore },
        after: {
          recordsUpdated,
          reportedInForm26Q: markFiled,
          ackNumber: ackNumber ?? null,
          recordId: recordId ?? null,
          exportedAt: body.exportedAt ?? null,
        },
      };
    },
  },
  {
    strictBody: true,
    precheck: async ({ body, actor }) => {
      requireFilingAdmin(actor.role);
      if (marksFiled(body) && !body.recordId) {
        exportedIds.set(body, await filedRecordIds(body));
      }
    },
  },
);

export const PATCH = POST;
