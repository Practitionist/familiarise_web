/**
 * Reads behind the TDS tab: one quarter's deductees, the closed quarters with
 * no filing recorded, and the records a quarter's return export holds. Every
 * figure comes from the stored TDS records; nothing here writes.
 */

import prisma from "@/lib/prisma";
import {
  indianFyQuarterOf,
  tdsReturnCoverageSchema,
  tdsReturnCoverageStoragePath,
  type TdsReturnCoverage,
} from "@/lib/compliance/tds-return";
import { readPrivateFinanceObject } from "@/lib/storage/private-finance-object";

import { CSV_EXPORT_ROW_CAP } from "./csv-export";
import type {
  TdsDeducteeKind,
  TdsDueQuarter,
  TdsQuarterRow,
} from "./tds-schemas";

interface DeducteeRef {
  expertProfileId: string | null;
  organizationId: string | null;
}

/** A quarter's records for one deductee that share a section, challan, certificate and filing state. */
interface TdsQuarterGroup extends DeducteeRef {
  tdsSection: string | null;
  challanNumber: string | null;
  certificateNumber: string | null;
  isReportedInForm26Q: boolean;
  tdsPaise: number;
  /** The highest year-to-date amount credited that the group's records carry. */
  creditedToDatePaise: number;
  recordCount: number;
}

/** The highest year-to-date amount credited to a deductee in the quarters before. */
interface TdsEarlierGroup extends DeducteeRef {
  creditedToDatePaise: number;
}

type TdsQuarterDeductee = Pick<
  TdsQuarterRow,
  | "id"
  | "kind"
  | "sections"
  | "creditedPaise"
  | "tdsPaise"
  | "challans"
  | "certificates"
  | "recordCount"
  | "unfiledCount"
> &
  DeducteeRef;

const deducteeId = (ref: DeducteeRef): string =>
  ref.expertProfileId
    ? `expert:${ref.expertProfileId}`
    : `org:${ref.organizationId ?? "unknown"}`;

/** The most grouped rows one quarter read takes, for the page and its export alike. */
export const TDS_QUARTER_GROUP_CAP = CSV_EXPORT_ROW_CAP;

/**
 * The groups to fold from a read, in deductee order, that took one row past the cap. A capped
 * read stops partway through a deductee's groups, so that deductee is left out whole and every
 * figure that remains is complete.
 */
export function wholeDeducteeGroups<Group extends DeducteeRef>(
  groups: readonly Group[],
  cap: number = TDS_QUARTER_GROUP_CAP,
): { groups: readonly Group[]; capped: boolean } {
  if (groups.length <= cap) return { groups, capped: false };
  const cutDeductee = deducteeId(groups[cap]);
  return {
    groups: groups
      .slice(0, cap)
      .filter((group) => deducteeId(group) !== cutDeductee),
    capped: true,
  };
}

const deducteeKind = (ref: DeducteeRef): TdsDeducteeKind =>
  ref.expertProfileId ? "EXPERT" : "ORGANIZATION";

const alphabetical = (values: ReadonlySet<string>): string[] =>
  [...values].sort((a, b) => a.localeCompare(b));

interface DeducteeTotals extends DeducteeRef {
  sections: Set<string>;
  challans: Set<string>;
  certificates: Set<string>;
  tdsPaise: number;
  creditedToDatePaise: number;
  recordCount: number;
  unfiledCount: number;
}

const emptyTotals = (ref: DeducteeRef): DeducteeTotals => ({
  expertProfileId: ref.expertProfileId,
  organizationId: ref.organizationId,
  sections: new Set(),
  challans: new Set(),
  certificates: new Set(),
  tdsPaise: 0,
  creditedToDatePaise: 0,
  recordCount: 0,
  unfiledCount: 0,
});

function addGroup(totals: DeducteeTotals, group: TdsQuarterGroup): void {
  totals.tdsPaise += group.tdsPaise;
  totals.creditedToDatePaise = Math.max(
    totals.creditedToDatePaise,
    group.creditedToDatePaise,
  );
  totals.recordCount += group.recordCount;
  if (!group.isReportedInForm26Q) totals.unfiledCount += group.recordCount;
  if (group.tdsSection) totals.sections.add(group.tdsSection);
  if (group.challanNumber) totals.challans.add(group.challanNumber);
  if (group.certificateNumber) totals.certificates.add(group.certificateNumber);
}

/** Largest withholding first; the id breaks ties so a page is stable. */
const byWithholding = (a: TdsQuarterDeductee, b: TdsQuarterDeductee) =>
  b.tdsPaise - a.tdsPaise || a.id.localeCompare(b.id);

/**
 * One row per deductee for a quarter. The amount credited in the quarter is
 * the rise in the stored year-to-date figure since the quarters before, the
 * same reading the year's quarter totals use.
 */
export function foldQuarterDeductees(
  groups: readonly TdsQuarterGroup[],
  earlier: readonly TdsEarlierGroup[],
): TdsQuarterDeductee[] {
  const creditedBefore = new Map(
    earlier.map((group) => [deducteeId(group), group.creditedToDatePaise]),
  );
  const byDeductee = new Map<string, DeducteeTotals>();
  for (const group of groups) {
    const id = deducteeId(group);
    const totals = byDeductee.get(id) ?? emptyTotals(group);
    addGroup(totals, group);
    byDeductee.set(id, totals);
  }
  return [...byDeductee.entries()]
    .map(([id, totals]) => ({
      id,
      kind: deducteeKind(totals),
      expertProfileId: totals.expertProfileId,
      organizationId: totals.organizationId,
      sections: alphabetical(totals.sections),
      creditedPaise: Math.max(
        0,
        totals.creditedToDatePaise - (creditedBefore.get(id) ?? 0),
      ),
      tdsPaise: totals.tdsPaise,
      challans: alphabetical(totals.challans),
      certificates: alphabetical(totals.certificates),
      recordCount: totals.recordCount,
      unfiledCount: totals.unfiledCount,
    }))
    .sort(byWithholding);
}

type DeducteeIdentity = Pick<
  TdsQuarterRow,
  "name" | "email" | "userId" | "panLast4" | "isPanVerified"
> & {
  /** Everything a search may match, beyond what the row shows. */
  searchTerms: (string | null | undefined)[];
};

const NO_IDENTITY: DeducteeIdentity = {
  name: null,
  email: null,
  userId: null,
  panLast4: null,
  isPanVerified: null,
  searchTerms: [],
};

/** Who each deductee is, in one read per kind. */
async function readIdentities(
  deductees: readonly TdsQuarterDeductee[],
  showEmail: boolean,
): Promise<Map<string, DeducteeIdentity>> {
  const profileIds = deductees.flatMap((d) =>
    d.expertProfileId ? [d.expertProfileId] : [],
  );
  const orgIds = deductees.flatMap((d) =>
    d.expertProfileId || !d.organizationId ? [] : [d.organizationId],
  );
  const [profiles, orgs] = await Promise.all([
    profileIds.length > 0
      ? prisma.expertProfile.findMany({
          relationLoadStrategy: "join",
          where: { id: { in: profileIds } },
          select: {
            id: true,
            userId: true,
            user: { select: { name: true, email: true } },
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
            taxInfo: { select: { legalName: true, panLast4: true } },
          },
        })
      : [],
  ]);
  const identities = new Map<string, DeducteeIdentity>();
  for (const profile of profiles) {
    const email = showEmail ? profile.user.email : null;
    const panLast4 = profile.taxInfo?.panLast4 ?? null;
    identities.set(`expert:${profile.id}`, {
      name: profile.user.name,
      email,
      userId: profile.userId,
      panLast4,
      isPanVerified: profile.taxInfo?.isPanVerified ?? false,
      searchTerms: [profile.user.name, email, panLast4],
    });
  }
  for (const org of orgs) {
    const panLast4 = org.taxInfo?.panLast4 ?? null;
    identities.set(`org:${org.id}`, {
      name: org.taxInfo?.legalName ?? org.name,
      email: null,
      userId: null,
      panLast4,
      isPanVerified: null,
      searchTerms: [org.name, org.taxInfo?.legalName, panLast4],
    });
  }
  return identities;
}

const matchesSearch = (identity: DeducteeIdentity, needle: string) =>
  identity.searchTerms.some((term) => term?.toLowerCase().includes(needle));

/**
 * The quarter's records grouped in the database, in deductee order so one deductee's groups are
 * adjacent, with one row past the cap so a capped read is known.
 */
async function readQuarterGroups(
  financialYear: string,
  quarter: number,
): Promise<TdsQuarterGroup[]> {
  const groups = await prisma.tDSRecord.groupBy({
    by: [
      "expertProfileId",
      "organizationId",
      "tdsSection",
      "challanNumber",
      "certificateNumber",
      "isReportedInForm26Q",
    ],
    where: { financialYear, quarter },
    _sum: { tdsAmountPaise: true },
    _max: { cumulativeAmountCreditedPaise: true },
    _count: true,
    orderBy: [
      { expertProfileId: "asc" },
      { organizationId: "asc" },
      { tdsSection: "asc" },
      { challanNumber: "asc" },
      { certificateNumber: "asc" },
      { isReportedInForm26Q: "asc" },
    ],
    take: TDS_QUARTER_GROUP_CAP + 1,
  });
  // Grouped sums arrive as BigInt; the client's number mapping covers rows only.
  return groups.map((group) => ({
    expertProfileId: group.expertProfileId,
    organizationId: group.organizationId,
    tdsSection: group.tdsSection,
    challanNumber: group.challanNumber,
    certificateNumber: group.certificateNumber,
    isReportedInForm26Q: group.isReportedInForm26Q,
    tdsPaise: Number(group._sum.tdsAmountPaise ?? 0),
    creditedToDatePaise: Number(group._max.cumulativeAmountCreditedPaise ?? 0),
    recordCount: group._count,
  }));
}

const uniqueIds = (ids: readonly (string | null)[]): string[] => [
  ...new Set(ids.flatMap((id) => (id ? [id] : []))),
];

/**
 * The year-to-date figure each of the quarter's deductees reached in the quarters before. A
 * record names one deductee, so the read answers at most one group for each of them.
 */
async function readEarlierGroups(
  financialYear: string,
  quarter: number,
  deductees: readonly DeducteeRef[],
): Promise<TdsEarlierGroup[]> {
  if (quarter <= 1 || deductees.length === 0) return [];
  const groups = await prisma.tDSRecord.groupBy({
    by: ["expertProfileId", "organizationId"],
    where: {
      financialYear,
      quarter: { lt: quarter },
      OR: [
        {
          expertProfileId: {
            in: uniqueIds(deductees.map((d) => d.expertProfileId)),
          },
        },
        {
          organizationId: {
            in: uniqueIds(deductees.map((d) => d.organizationId)),
          },
        },
      ],
    },
    _max: { cumulativeAmountCreditedPaise: true },
  });
  return groups.map((group) => ({
    expertProfileId: group.expertProfileId,
    organizationId: group.organizationId,
    creditedToDatePaise: Number(group._max.cumulativeAmountCreditedPaise ?? 0),
  }));
}

function toQuarterRow(
  deductee: TdsQuarterDeductee,
  identity: DeducteeIdentity,
): TdsQuarterRow {
  return {
    id: deductee.id,
    kind: deductee.kind,
    name: identity.name,
    email: identity.email,
    userId: identity.userId,
    panLast4: identity.panLast4,
    isPanVerified: identity.isPanVerified,
    organizationId:
      deductee.kind === "ORGANIZATION" ? deductee.organizationId : null,
    sections: deductee.sections,
    creditedPaise: deductee.creditedPaise,
    tdsPaise: deductee.tdsPaise,
    challans: deductee.challans,
    certificates: deductee.certificates,
    recordCount: deductee.recordCount,
    unfiledCount: deductee.unfiledCount,
  };
}

export interface TdsQuarterRead {
  rows: TdsQuarterRow[];
  /**
   * Set when the quarter holds more grouped rows than one read takes: how many deductees the
   * read kept, before any search. Null when it read the whole quarter.
   */
  cappedDeductees: number | null;
}

/**
 * The deductees with a record in the quarter, largest withholding first, from reads the
 * database bounds. `q` matches a name, an email the viewer may see, or the last four of a PAN.
 */
export async function readTdsQuarter(args: {
  financialYear: string;
  quarter: number;
  q?: string;
  showEmail: boolean;
}): Promise<TdsQuarterRead> {
  const { financialYear, quarter } = args;
  const { groups, capped } = wholeDeducteeGroups(
    await readQuarterGroups(financialYear, quarter),
  );
  const deductees = foldQuarterDeductees(
    groups,
    await readEarlierGroups(financialYear, quarter, groups),
  );
  const identities = await readIdentities(deductees, args.showEmail);
  const needle = args.q?.toLowerCase();
  const rows = deductees.flatMap((deductee) => {
    const identity = identities.get(deductee.id) ?? NO_IDENTITY;
    if (needle && !matchesSearch(identity, needle)) return [];
    return [toQuarterRow(deductee, identity)];
  });
  return { rows, cappedDeductees: capped ? deductees.length : null };
}

interface UnfiledQuarterGroup {
  financialYear: string;
  quarter: number;
  tdsPaise: number;
  recordCount: number;
}

/** Quarters in order of time: a financial year label starts with its first calendar year. */
const periodOrder = (period: { financialYear: string; quarter: number }) =>
  Number.parseInt(period.financialYear.slice(0, 4), 10) * 4 + period.quarter;

/**
 * The quarters a return can be filed for: those that ended before `now` in
 * India and still hold a record with no filing recorded. Oldest first.
 */
export function closedUnfiledQuarters(
  groups: readonly UnfiledQuarterGroup[],
  now: Date,
): TdsDueQuarter[] {
  const open = periodOrder(indianFyQuarterOf(now));
  return groups
    .filter((group) => group.recordCount > 0 && periodOrder(group) < open)
    .sort((a, b) => periodOrder(a) - periodOrder(b));
}

export async function readDueQuarters(
  now: Date = new Date(),
): Promise<TdsDueQuarter[]> {
  const groups = await prisma.tDSRecord.groupBy({
    by: ["financialYear", "quarter"],
    where: { isReportedInForm26Q: false },
    _sum: { tdsAmountPaise: true },
    _count: true,
  });
  return closedUnfiledQuarters(
    groups.map((group) => ({
      financialYear: group.financialYear,
      quarter: group.quarter,
      tdsPaise: Number(group._sum.tdsAmountPaise ?? 0),
      recordCount: group._count,
    })),
    now,
  );
}

/** The quarter's current return export: its CSV and the records in it; null when none was made. */
export async function readTdsReturnCoverage(
  financialYear: string,
  quarter: number,
): Promise<TdsReturnCoverage | null> {
  const stored = await readPrivateFinanceObject(
    tdsReturnCoverageStoragePath(financialYear, quarter),
  );
  return stored
    ? tdsReturnCoverageSchema.parse(JSON.parse(stored.toString("utf8")))
    : null;
}
