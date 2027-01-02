/**
 * TDS quarterly return draft (#1230) — Form 140 for FY 2026-27 onward, Form
 * 26Q for earlier years. Aggregates TDSRecord rows for the requested FY+quarter into a
 * deductee-wise draft, prints the MASKED draft for the filing workflow, and
 * writes the full-PAN CSV the chartered accountant imports into the private
 * Supabase bucket, with the ids of the records it holds beside it. A person files
 * the return; recording that filing stamps isReportedInForm26Q on those ids.
 *
 * #1354 — both withholding rails are in scope now. Host-organisation payouts
 * write a TDSRecord at completion, so the draft groups by (deductee type,
 * deductee id, section) and resolves each rail's identity from its own tax satellite.
 *
 * PAN handling: the draft that reaches stdout, Sentry and any log sink carries
 * `panLast4` only. The decrypted PAN exists in this process just long enough
 * to be written into the private CSV, and the job logs the storage path rather
 * than the object.
 */

import prisma from "@/lib/prisma";
import * as Sentry from "@sentry/nextjs";
import {
  buildTdsReturnCsv,
  buildTdsReturnDraft,
  closedIndianFyQuarterOf,
  nextTdsReturnCsvPath,
  tdsDeducteeKey,
  tdsReturnCoverageStoragePath,
  type TdsReturnCoverage,
  type TdsReturnSourceRow,
} from "@/lib/compliance/tds-return";
import {
  accumulateByDeductee,
  creditedByLine,
  deducteeOf,
  type QuarterCredit,
  readYearRecords,
  runningTotalsBefore,
} from "@/lib/compliance/tds-credit";
import { equivalentTdsSections } from "@/lib/compliance/tds";
import { readTdsReturnCoverage } from "@/lib/backoffice/tds-quarter";
import { decryptPAN } from "@/lib/payments/tax/pan-crypto";
import { uploadPrivateFinanceObject } from "@/lib/storage/private-finance-object";
import { withCronLock } from "@/lib/cron/with-cron-lock";

/** India has no DST, so the offset is a constant rather than a tz lookup. */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * EXCLUSIVE upper bound of the requested fiscal quarter, as a UTC instant.
 *
 * CR #1354 r1 — the quarter closes at 00:00 IST on the first of the month
 * after it, which is 18:30 UTC the day before. Both halves matter: an
 * inclusive UTC-midnight bound admitted a rate row effective exactly at the
 * next quarter's start (the seeds date rate rows at `T00:00:00+05:30`, so
 * every April rate is stored at 18:30Z on 31 March and was landing in Q4),
 * which is the misclassification the caller's comment forbids.
 */
function quarterEndExclusiveUTC(financialYear: string, quarter: number): Date {
  const fyStartYear = Number.parseInt(financialYear.slice(0, 4), 10);
  // Q1 ends Jun, Q2 Sep, Q3 Dec, Q4 Mar of the following calendar year.
  const monthAfterEnd = 3 + quarter * 3; // 0-indexed month AFTER the quarter
  return new Date(Date.UTC(fyStartYear, monthAfterEnd, 1) - IST_OFFSET_MS);
}

/**
 * The FY+quarter this run exports.
 *
 * CR #1354 r1 — the default is the quarter that CLOSED, not the one containing
 * today. The workflow fires on the fifth of the month after a quarter ends, so
 * deriving the period from "now" made a 5 April run export five days of the
 * new FY instead of the quarter that is due. Both halves come from the same
 * instant; taking the year from one clock and the quarter from another is how
 * impossible periods like FY 2025-26 Q1 get filed.
 */
function resolveReturnPeriod(requested: {
  financialYear?: string;
  quarter?: number;
}): {
  financialYear: string;
  quarter: number;
} {
  const closed = closedIndianFyQuarterOf(new Date());
  return {
    financialYear: requested.financialYear ?? closed.financialYear,
    quarter: requested.quarter ?? closed.quarter,
  };
}

type Identity = {
  name: string | null;
  panEncrypted: Buffer | Uint8Array | null;
  panLast4: string | null;
  gstin: string | null;
};

/** Deductee identity, resolved from each rail's own tax satellite. */
async function loadDeducteeIdentities(
  expertIds: string[],
  organizationIds: string[],
): Promise<Map<string, Identity>> {
  const identityByKey = new Map<string, Identity>();

  if (expertIds.length > 0) {
    const profiles = await prisma.expertProfile.findMany({
      where: { id: { in: expertIds } },
      select: {
        id: true,
        user: { select: { name: true } },
        taxInfo: {
          select: { panEncrypted: true, panLast4: true, gstin: true },
        },
      },
    });
    for (const p of profiles) {
      identityByKey.set(tdsDeducteeKey("EXPERT", p.id), {
        name: p.user?.name ?? null,
        panEncrypted: p.taxInfo?.panEncrypted ?? null,
        panLast4: p.taxInfo?.panLast4 ?? null,
        gstin: p.taxInfo?.gstin ?? null,
      });
    }
  }
  if (organizationIds.length > 0) {
    const orgs = await prisma.organization.findMany({
      where: { id: { in: organizationIds } },
      select: {
        id: true,
        name: true,
        taxInfo: {
          select: {
            legalName: true,
            panEncrypted: true,
            panLast4: true,
            gstin: true,
          },
        },
      },
    });
    for (const o of orgs) {
      identityByKey.set(tdsDeducteeKey("ORGANIZATION", o.id), {
        // #1354 — the return needs the name on the PAN; `name` is the
        // editable trade name and is only the fallback.
        name: o.taxInfo?.legalName ?? o.name,
        panEncrypted: o.taxInfo?.panEncrypted ?? null,
        panLast4: o.taxInfo?.panLast4 ?? null,
        gstin: o.taxInfo?.gstin ?? null,
      });
    }
  }
  return identityByKey;
}

/**
 * §393 payment codes keyed by the recorded section, each from the newest rate
 * row for that section or its cross-cutover equivalent already in force when
 * the quarter closed. A rate that took effect after the quarter misclassifies it.
 */
export async function loadPaymentCodesBySection(
  sections: string[],
  financialYear: string,
  quarter: number,
): Promise<Map<string, string | null>> {
  const paymentCodeBySection = new Map<string, string | null>();
  if (sections.length === 0) return paymentCodeBySection;

  const rates = await prisma.tdsRate.findMany({
    where: {
      section: { in: [...new Set(sections.flatMap(equivalentTdsSections))] },
      effectiveFrom: { lt: quarterEndExclusiveUTC(financialYear, quarter) },
    },
    orderBy: { effectiveFrom: "desc" },
    select: { section: true, paymentCode: true },
  });
  for (const section of sections) {
    const aliases = equivalentTdsSections(section);
    const newest = rates.find((r) => aliases.includes(r.section));
    paymentCodeBySection.set(section, newest?.paymentCode ?? null);
  }
  return paymentCodeBySection;
}

/** Accumulators → the builder's source rows, one deductee at a time. */
export function buildSourceRows(
  byDeductee: Map<string, QuarterCredit>,
  baselineByDeductee: Map<string, number>,
  identityByKey: Map<string, Identity>,
  paymentCodeBySection: Map<string, string | null>,
): TdsReturnSourceRow[] {
  const rows: TdsReturnSourceRow[] = [];
  for (const { line: acc, creditedPaise } of creditedByLine(
    byDeductee,
    baselineByDeductee,
  )) {
    // Every record of this line is on a filed return already.
    if (!acc.hasDueRecords) continue;
    const key = tdsDeducteeKey(acc.deducteeType, acc.deducteeId);
    const identity = identityByKey.get(key);
    const shared = {
      deducteeType: acc.deducteeType,
      deducteeId: acc.deducteeId,
      deducteeName: identity?.name ?? null,
      deducteePanLast4: identity?.panLast4 ?? null,
      deducteeGstin: identity?.gstin ?? null,
      tdsSection: acc.section,
      paymentCode: acc.section
        ? (paymentCodeBySection.get(acc.section) ?? null)
        : null,
    };
    if (creditedPaise < 0) {
      Sentry.logger.warn("tds-return-draft:negative-credited-base-clamped", {
        deducteeKey: key,
        deducteeType: acc.deducteeType,
        deducteeId: acc.deducteeId,
        rawCreditedPaise: creditedPaise,
      });
    }
    rows.push({
      ...shared,
      amountCreditedPaise: Math.max(0, creditedPaise),
      tdsDeductedPaise: acc.tdsNetPaise,
      isReversal: false,
    });
    // Reversals stay a separate source row so the draft can report them
    // as their own return line without losing the netted total.
    if (acc.reversalPaise !== 0) {
      rows.push({
        ...shared,
        amountCreditedPaise: 0,
        tdsDeductedPaise: acc.reversalPaise,
        isReversal: true,
      });
    }
  }
  return rows;
}

/**
 * Decrypt per deductee, in this process only. A failure here degrades one line
 * to a blank PAN (which the s.397(2) warning already flags) rather than
 * failing the whole quarter's export.
 */
function decryptPansByDeducteeKey(
  identityByKey: Map<string, Identity>,
): Map<string, string | null> {
  const fullPanByDeducteeKey = new Map<string, string | null>();
  for (const [key, identity] of identityByKey) {
    if (!identity.panEncrypted) {
      fullPanByDeducteeKey.set(key, null);
      continue;
    }
    try {
      fullPanByDeducteeKey.set(
        key,
        decryptPAN(Buffer.from(identity.panEncrypted)),
      );
    } catch (err) {
      fullPanByDeducteeKey.set(key, null);
      // The key names the deductee, never the PAN or the ciphertext.
      console.error(
        `[tds-return-draft] PAN decrypt failed for ${key}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return fullPanByDeducteeKey;
}

/**
 * The locked export, driven by the `/api/cleanup/tds-return-draft` twin;
 * `cleanupRoute` applies the maintenance guard.
 */
export async function runTdsReturnDraftExport(
  requested: { financialYear?: string; quarter?: number } = {},
): Promise<{
  financialYear: string;
  quarter: number;
  deducteeCount: number;
  alreadyReported: number;
  warnings: string[];
  storagePath: string;
}> {
  // Fail-closed: two runs at once would write to the same CSV.
  return await withCronLock(
    "tds-26q-draft-export",
    { failMode: "closed" },
    async ({ signal }) => {
      const { financialYear, quarter } = resolveReturnPeriod(requested);
      const exportedAt = new Date().toISOString();

      const yearRecords = await readYearRecords(financialYear, quarter);
      const records = yearRecords.filter((r) => r.quarter === quarter);

      const alreadyReported = records.filter(
        (r) => r.isReportedInForm26Q,
      ).length;

      const byDeductee = accumulateByDeductee(records);
      const expertIds = [...byDeductee.values()]
        .filter((a) => a.deducteeType === "EXPERT")
        .map((a) => a.deducteeId);
      const organizationIds = [...byDeductee.values()]
        .filter((a) => a.deducteeType === "ORGANIZATION")
        .map((a) => a.deducteeId);

      const baselineByDeductee = runningTotalsBefore(yearRecords, quarter);
      const identityByKey = await loadDeducteeIdentities(
        expertIds,
        organizationIds,
      );
      const sections = [
        ...new Set(
          [...byDeductee.values()]
            .map((a) => a.section)
            .filter((s): s is string => !!s),
        ),
      ];
      const paymentCodeBySection = await loadPaymentCodesBySection(
        sections,
        financialYear,
        quarter,
      );

      const rows = buildSourceRows(
        byDeductee,
        baselineByDeductee,
        identityByKey,
        paymentCodeBySection,
      );

      const draft = buildTdsReturnDraft(rows, financialYear, quarter);
      if (alreadyReported > 0) {
        draft.warnings.push(
          `${alreadyReported} record(s) in scope are stamped isReportedInForm26Q and were excluded — amendatory filings are manual.`,
        );
      }

      // Masked: the draft carries panLast4 only, never a full PAN.
      console.log("[tds-return-draft]", JSON.stringify(draft, null, 2));
      for (const w of draft.warnings) {
        console.warn(`[tds-return-draft] WARN ${w}`);
      }

      // ---- Full-PAN CSV → private bucket -----------------------------
      const current = await readTdsReturnCoverage(financialYear, quarter);
      const storagePath = nextTdsReturnCsvPath(
        financialYear,
        quarter,
        current?.csvPath ?? null,
      );
      signal.throwIfAborted();
      await uploadPrivateFinanceObject({
        storagePath,
        body: Buffer.from(
          buildTdsReturnCsv(draft, decryptPansByDeducteeKey(identityByKey)),
          "utf8",
        ),
        contentType: "text/csv; charset=utf-8",
      });
      // Written last: until it names the new CSV, the previous export stays the
      // one that is downloaded and filed.
      const coverage: TdsReturnCoverage = {
        exportedAt,
        csvPath: storagePath,
        recordIds: records.flatMap((r) =>
          r.isReportedInForm26Q || !deducteeOf(r) ? [] : [r.id],
        ),
      };
      signal.throwIfAborted();
      await uploadPrivateFinanceObject({
        storagePath: tdsReturnCoverageStoragePath(financialYear, quarter),
        body: Buffer.from(JSON.stringify(coverage), "utf8"),
        contentType: "application/json; charset=utf-8",
      });
      // Path only — the object itself is the one place a full PAN lives, and
      // it is reachable solely through the authenticated admin route.
      console.log(`[tds-return-draft] CSV written to ${storagePath}`);

      if (rows.length === 0) {
        Sentry.logger.warn("job:tds-return-draft-empty", {
          financialYear,
          quarter,
        });
      }

      return {
        financialYear,
        quarter,
        deducteeCount: rows.length,
        alreadyReported,
        warnings: draft.warnings,
        storagePath,
      };
    },
  );
}
