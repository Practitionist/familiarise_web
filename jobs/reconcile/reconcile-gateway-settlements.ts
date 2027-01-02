/**
 * Daily Razorpay settlement reconciliation (ticker, 06:30–12:30 UTC window).
 *
 * Each run walks the settlement recon report forward one IST day at a time,
 * from the day after the last day read in full to yesterday, then reads the
 * last two days again. It stores the valid lines, matches each to our money
 * row, books a missing capture fee under `gatewayfee:<pay_id>`, re-matches
 * lines still unresolved, and posts one `settlement:<setl_id>` journal
 * (GATEWAY_CLEARING to CASH) only when the stored lines add up to the
 * settlement entity's amount. Every bound (pages, days, lines, settlement
 * reads) resumes from one continuation record kept as the job's checkpoint.
 * A posted journal is never edited; a difference is reported.
 */
import { z } from "zod";
import type {
  GatewaySettlementLineStatus,
  GatewaySettlementMatchKind,
  Prisma,
} from "@prisma/client";
import prisma from "@/lib/prisma";
import {
  readJobCheckpoint,
  withCronLock,
  type CronLease,
} from "@/lib/cron/with-cron-lock";
import type { ConfigSkip } from "@/lib/cron/config-skip";
import {
  InvalidDateParamError,
  InvalidResumeParamError,
} from "@/lib/cron/date-param";
import { startDeadline, untilAborted } from "@/lib/cron/run-deadline";
import {
  getRazorpayClient,
  withRazorpaySdkTimeout,
} from "@/lib/payments/core/razorpay";
import {
  gatewayFeeKey,
  postGatewayFee,
} from "@/lib/payments/ledger/gateway-fee";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import { gatewayRefundPaise } from "@/lib/payments/dispute-taken-twice";
import { gatewayReceivableKey } from "@/lib/payments/ledger/gateway-receivable";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { reportSentryMessage } from "@/lib/observability/report";
import { reportStandingFinding } from "@/lib/observability/standing-finding";
import { sumPaise } from "@/lib/payments/utils/money";
import { gatewayCurrencySchema } from "@/schemas/webhooks/razorpay";

const RECONCILE_GATEWAY_SETTLEMENTS_JOB = "reconcile-gateway-settlements";

/** Razorpay's maximum `count` for the recon endpoint. */
const PAGE_SIZE = 1000;
const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Days of the report one run reads; a longer gap is closed over the next runs. */
const MAX_DAYS_PER_RUN = 10;
/** Pages of one day a run reads; a larger day resumes at the next page on the next run. */
const MAX_PAGES_PER_DAY = 20;
/** Held settlements about to leave the lookback, or beyond it, that are kept eligible by id. */
const MAX_HELD_RETRIES = 100;
/** A held settlement this close to the lookback's far edge is kept by id before it ages out. */
const HELD_RETRY_MARGIN_DAYS = 2;
/** Dates whose report failed and which the walk passed over; one is retried each run. */
const MAX_FAILED_DAYS = 5;
/** One report page gets this long, so a date that times out cannot spend the run's whole time budget. */
const REPORT_TIMEOUT_MS = 8_000;
/** Settlements settled longer ago than this are examined only until a full pass has covered the days read. */
const SETTLEMENT_LOOKBACK_DAYS = 60;
/** Settlement entities one run fetches; the next run goes on after the last one. */
const MAX_SETTLEMENTS_PER_RUN = 50;
/** Unresolved lines one run re-matches; the next run goes on after the last one. */
const REMATCH_BATCH = 200;
const UNRESOLVED_STATUSES: GatewaySettlementLineStatus[] = [
  "UNMATCHED",
  "AMOUNT_MISMATCH",
  "FEE_MISMATCH",
];

const amountSchema = z.number().int();
const reconRowSchema = z
  .object({
    entity_id: z.string().min(1),
    type: z.string().min(1),
    amount: amountSchema,
    /** Absent reads as INR. */
    currency: gatewayCurrencySchema.nullish(),
    fee: amountSchema.nullable().optional(),
    tax: amountSchema.nullable().optional(),
    debit: amountSchema.nullable().optional(),
    credit: amountSchema.nullable().optional(),
    settlement_id: z.string().nullable().optional(),
    settlement_utr: z.string().nullable().optional(),
    settled_at: z.number().int().nullable().optional(),
    order_id: z.string().nullable().optional(),
    payment_id: z.string().nullable().optional(),
    dispute_id: z.string().nullable().optional(),
  })
  .passthrough();
type ReconRow = z.infer<typeof reconRowSchema>;

/** Rows are validated one at a time, so one bad row never rejects its page. */
const reconPageSchema = z
  .object({ items: z.array(z.unknown()).default([]) })
  .passthrough();

/** True when the gateway names no currency, or INR: only then are its figures paise. */
const isInr = (row: { currency?: string | null }): boolean =>
  (row.currency ?? SETTLEMENT_CURRENCY) === SETTLEMENT_CURRENCY;

const settlementEntitySchema = z
  .object({
    id: z.string(),
    amount: z.number().int(),
    currency: gatewayCurrencySchema.nullish(),
  })
  .passthrough();

const dayKeySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * Where the next run resumes: the last day read in full, the page a capped day
 * stopped at, the last line re-matched, and the settlement examination pass.
 * `settle.from` is the earliest day read that no full pass has covered yet;
 * `stale` says such a day was read while a pass was under way.
 * `failedDays` are days at or before `read` whose report could not be read,
 * or whose retry was cut; `failedSkips` is the page such a retry stopped at.
 * `reread` is the page a re-read of one of the last two days stopped at.
 * `settle.held` are held settlements kept in the cohort by id once their lines
 * are at or beyond the lookback's far edge, until they are posted.
 * `settle.foreign` are unposted settlements with a line not in INR: their
 * stored lines are never all of them, so no run posts one by itself. The list
 * has no cap: an id dropped from it would let its settlement post.
 */
const continuationSchema = z.object({
  read: dayKeySchema.nullable(),
  day: z
    .object({ key: dayKeySchema, skip: z.number().int().nonnegative() })
    .nullable(),
  rematchAfter: z.string().nullable(),
  settle: z.object({
    from: dayKeySchema.nullable(),
    after: z.string().nullable(),
    stale: z.boolean(),
    held: z.array(z.string()).max(MAX_HELD_RETRIES).default([]),
    foreign: z.array(z.string()).default([]),
  }),
  failedDays: z.array(dayKeySchema).max(MAX_FAILED_DAYS).default([]),
  failedSkips: z
    .array(
      z.object({ key: dayKeySchema, skip: z.number().int().nonnegative() }),
    )
    .max(MAX_FAILED_DAYS)
    .default([]),
  reread: z
    .array(
      z.object({ key: dayKeySchema, skip: z.number().int().nonnegative() }),
    )
    .max(2)
    .default([]),
});
type Continuation = z.infer<typeof continuationSchema>;

const freshContinuation = (): Continuation => ({
  read: null,
  day: null,
  rematchAfter: null,
  settle: { from: null, after: null, stale: false, held: [], foreign: [] },
  failedDays: [],
  failedSkips: [],
  reread: [],
});

/** The stored continuation; a missing or unreadable one starts the walk from the stored lines. */
async function readContinuation(): Promise<Continuation> {
  const stored = await readJobCheckpoint(RECONCILE_GATEWAY_SETTLEMENTS_JOB);
  if (!stored) return freshContinuation();
  try {
    const parsed = continuationSchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : freshContinuation();
  } catch {
    return freshContinuation();
  }
}

/**
 * A bound that stopped a report read or the settlement examination before its
 * end. `reached` is the report rows read for the day, or the settlement
 * entities examined in this run, with `after` the last one examined.
 */
interface StoppedShort {
  bound:
    | "report-pages"
    | "settlement-reads"
    | "failed-days"
    | "held-retries"
    | "deadline";
  stage: "report" | "settlements";
  /** The IST day being read or examined; absent for the scheduled settlement cohort. */
  date?: string;
  reached: number;
  after?: string | null;
}

/**
 * Where a manual run of one date goes on: `skip` reads the report from that row, `after` leaves the
 * report, which was read in full, and examines the settlements after that id ("" for the first).
 */
export type ManualResume = { skip: number } | { after: string };

interface SettlementReconResult {
  success: true;
  skipped?: ConfigSkip;
  fetched: number;
  inserted: number;
  feesPosted: number;
  settlementsPosted: number;
  /** Report rows that failed validation and were not stored. */
  rejectedRows: number;
  /** Report rows in a currency other than INR: none books a fee or is stored. */
  foreignLines: number;
  /** Stored lines whose match changed on this pass. */
  rematched: number;
  /** Settlements not booked because their lines do not add up to the settlement amount. */
  settlementsHeld: number;
  /** Posted settlement journals that differ from their stored lines. */
  postedMismatches: number;
  /** IST days up to yesterday still unread after this run. */
  daysBehind: number;
  /** IST days whose report could not be read in this run or is still waiting for a retry. */
  failedDays: string[];
  /** Every bound that cut this run short; empty when each read and the examination reached its end. */
  stoppedShort: StoppedShort[];
  /** True when every day up to yesterday is read and no settlement was left unexamined. */
  done: boolean;
  /** A manual run of one date cut short: the query that goes on from where it stopped. */
  resume?: ManualResume;
  /** The continuation record as JSON; a manual run of one date gives it only to record a new `settle.foreign` id. */
  checkpoint?: string;
  byStatus: Record<GatewaySettlementLineStatus, number>;
}

interface HeldSettlement {
  settlementId: string;
  linesNetPaise: number;
  /** Null when the settlement entity could not be read. */
  settlementAmountPaise: number | null;
  /** When its oldest stored line settled. */
  oldestLineAt: Date | null;
}

interface PostedMismatch {
  settlementId: string;
  /** What the posted journal moved into CASH; negative is out of it. */
  postedCashPaise: number;
  /** Credits less debits of the stored lines, in the same sign. */
  linesNetPaise: number;
}

interface ReportFailure {
  date: string;
  message: string;
}

/** A report row not in INR, and the settlement it belongs to. */
interface ForeignLine {
  entityId: string;
  settlementId: string | null;
}

interface SettlementFindings {
  foreignLines: ForeignLine[];
  held: HeldSettlement[];
  postedMismatches: PostedMismatch[];
  reportFailures: ReportFailure[];
}

const noFindings = (): SettlementFindings => ({
  foreignLines: [],
  held: [],
  postedMismatches: [],
  reportFailures: [],
});

interface IstDay {
  year: number;
  month: number;
  day: number;
  start: Date;
  end: Date;
}

/** The IST calendar day that starts at `start`, with its UTC bounds. */
function istDayFrom(start: Date): IstDay {
  const ist = new Date(start.getTime() + IST_OFFSET_MS);
  return {
    year: ist.getUTCFullYear(),
    month: ist.getUTCMonth() + 1,
    day: ist.getUTCDate(),
    start,
    end: new Date(start.getTime() + DAY_MS),
  };
}

/** The IST calendar day that contains `instant`. */
function istDayOf(instant: Date): IstDay {
  const shifted = instant.getTime() + IST_OFFSET_MS;
  return istDayFrom(
    new Date(Math.floor(shifted / DAY_MS) * DAY_MS - IST_OFFSET_MS),
  );
}

const dayKey = (day: IstDay): string =>
  `${day.year}-${String(day.month).padStart(2, "0")}-${String(day.day).padStart(2, "0")}`;

/** The IST day a `YYYY-MM-DD` key names, or null when it is not a calendar date. */
function dayFromKey(key: string): IstDay | null {
  if (!dayKeySchema.safeParse(key).success) return null;
  const [year, month, date] = key.split("-").map(Number);
  const day = istDayFrom(
    new Date(Date.UTC(year, month - 1, date) - IST_OFFSET_MS),
  );
  return dayKey(day) === key ? day : null;
}

interface LineMatch {
  matchedKind: GatewaySettlementMatchKind;
  matchedId: string | null;
  status: GatewaySettlementLineStatus;
  note: string | null;
}

interface PageLookups {
  payments: Map<string, { id: string; amount: number }>;
  topUps: Map<string, { id: string; amountPaise: number }>;
  invoices: Map<string, { id: string; bookedPaise: number | null }>;
  refunds: Map<string, { id: string; amountPaise: number }>;
  /** CONFIRMED top-ups by `pay_` id, for refunds that have no `Refund` row. */
  refundTopUps: Map<string, { id: string }>;
  /** Σ DEBIT of each `topup-refund:` / `invoice-refund:` journal, by key. */
  refundJournals: Map<string, number>;
  /** Disputes by `disp_` id, with every other figure the gateway moves for one: what it took, its fees, money taken twice. */
  disputes: Map<
    string,
    { id: string; amountPaise: number; explainedPaise: number[] }
  >;
  /** What of each `rfnd_` refund the bank had already taken back, booked as owed by the gateway. */
  refundedTwice: Map<string, number>;
  /** Our payment row by `pay_` id, for a refund booked only as owed back by the gateway. */
  refundPayments: Map<string, string>;
  /** Parked captures by `pay_` id; the amount is null when the capture is not in INR. */
  parkedCaptures: Map<string, { id: string; amountPaise: number | null }>;
  /** Refunds of parked captures by `rfnd_` id; the amount is null until the refund has succeeded and booked its journal. */
  parkedRefunds: Map<string, { id: string; amountPaise: number | null }>;
  bookedFees: Map<string, number>;
}

/** Σ DEBIT of each journal, keyed by its idempotency key. */
async function debitTotalsByKey(keys: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (keys.length === 0) return out;
  const txns = await prisma.ledgerTransaction.findMany({
    where: { idempotencyKey: { in: keys } },
    select: {
      idempotencyKey: true,
      entries: { where: { direction: "DEBIT" }, select: { amountPaise: true } },
    },
  });
  for (const t of txns) {
    out.set(
      t.idempotencyKey,
      t.entries.reduce((s, e) => s + sumPaise(e.amountPaise), 0),
    );
  }
  return out;
}

/** The signed CASH movement of each journal (debits less credits), by its idempotency key. */
async function cashMovementByKey(keys: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (keys.length === 0) return out;
  const txns = await prisma.ledgerTransaction.findMany({
    where: { idempotencyKey: { in: keys } },
    select: {
      idempotencyKey: true,
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  for (const t of txns) {
    out.set(
      t.idempotencyKey,
      t.entries
        .filter((e) => e.account.kind === "CASH")
        .reduce(
          (sum, e) =>
            sum +
            (e.direction === "DEBIT"
              ? sumPaise(e.amountPaise)
              : -sumPaise(e.amountPaise)),
          0,
        ),
    );
  }
  return out;
}

/** A parked amount in paise, or null when its capture is not in INR and so cannot be compared with a line. */
const inrMinor = (currency: string, amountMinor: number): number | null =>
  currency === SETTLEMENT_CURRENCY ? amountMinor : null;

const topUpRefundKey = (refundId: string) => `topup-refund:${refundId}`;
const invoiceRefundKey = (refundId: string) => `invoice-refund:${refundId}`;

async function loadPageLookups(rows: ReconRow[]): Promise<PageLookups> {
  const ids = (type: string) =>
    rows.filter((r) => r.type === type).map((r) => r.entity_id);
  const paymentIds = ids("payment");
  const refundIds = ids("refund");
  const refundPaymentIds = rows.flatMap((r) =>
    r.type === "refund" && r.payment_id ? [r.payment_id] : [],
  );
  const providerPaymentIds = [...paymentIds, ...refundPaymentIds];
  const disputeIds = rows
    .filter((r) => r.type === "adjustment" && r.dispute_id)
    .map((r) => r.dispute_id as string);

  const payments = await prisma.payment.findMany({
    where: { gatewayPaymentId: { in: paymentIds } },
    select: { id: true, gatewayPaymentId: true, amountPaise: true },
  });
  const topUps = await prisma.walletTopUp.findMany({
    where: { gatewayPaymentId: { in: providerPaymentIds } },
    select: {
      id: true,
      gatewayPaymentId: true,
      amountPaise: true,
      status: true,
    },
  });
  const invoices = await prisma.organizationInvoice.findMany({
    where: { providerPaymentId: { in: providerPaymentIds } },
    select: { id: true, providerPaymentId: true },
  });
  const receiptByRef = new Map(
    (
      await prisma.organizationInvoiceReceipt.findMany({
        where: { reference: { in: providerPaymentIds }, method: "GATEWAY" },
        select: { reference: true, invoiceId: true, amountPaise: true },
      })
    ).map((r) => [r.reference, r]),
  );
  const refunds = await prisma.refund.findMany({
    where: { refundId: { in: refundIds } },
    select: { id: true, refundId: true, amountPaise: true, metadata: true },
  });
  const disputes = await prisma.dispute.findMany({
    where: { disputeId: { in: disputeIds } },
    select: {
      id: true,
      disputeId: true,
      amountPaise: true,
      deductedAmountPaise: true,
      paymentId: true,
      fees: { select: { amountPaise: true } },
    },
  });
  const parkedCaptures = await prisma.parkedCapture.findMany({
    where: { gatewayPaymentId: { in: paymentIds } },
    select: {
      id: true,
      gatewayPaymentId: true,
      currency: true,
      amountMinor: true,
    },
  });
  const parkedRefunds = await prisma.parkedCaptureRefund.findMany({
    where: { gatewayRefundId: { in: refundIds } },
    select: {
      id: true,
      gatewayRefundId: true,
      amountMinor: true,
      status: true,
      parkedCapture: { select: { currency: true } },
    },
  });
  const invoicePaid = await debitTotalsByKey(
    invoices.map((i) => `invoicepaid:${i.id}`),
  );
  const fees = await debitTotalsByKey(paymentIds.map(gatewayFeeKey));
  // Same order as the refund webhook: a CONFIRMED top-up wins over an invoice.
  const refundTopUps = new Map(
    topUps.flatMap((t) =>
      t.gatewayPaymentId && t.status === "CONFIRMED"
        ? [[t.gatewayPaymentId, { id: t.id }] as const]
        : [],
    ),
  );
  const invoicePayIds = new Set([
    ...invoices.map((i) => i.providerPaymentId),
    ...receiptByRef.keys(),
  ]);
  const disputeExplained = await disputeFigures(disputes);
  const refundPayments = new Map(
    (
      await prisma.payment.findMany({
        where: { gatewayPaymentId: { in: refundPaymentIds } },
        select: { id: true, gatewayPaymentId: true },
      })
    ).flatMap((p) =>
      p.gatewayPaymentId ? [[p.gatewayPaymentId, p.id] as const] : [],
    ),
  );
  const refundedTwice = await twiceRefunded(rows, refundPayments);
  const refundJournals = await debitTotalsByKey(
    rows.flatMap((r) => {
      if (r.type !== "refund" || !r.payment_id) return [];
      if (refundTopUps.has(r.payment_id)) return [topUpRefundKey(r.entity_id)];
      return invoicePayIds.has(r.payment_id)
        ? [invoiceRefundKey(r.entity_id)]
        : [];
    }),
  );

  return {
    payments: new Map(
      payments.flatMap((p) =>
        p.gatewayPaymentId
          ? [[p.gatewayPaymentId, { id: p.id, amount: p.amountPaise }] as const]
          : [],
      ),
    ),
    topUps: new Map(
      topUps.flatMap((t) =>
        t.gatewayPaymentId
          ? [
              [
                t.gatewayPaymentId,
                { id: t.id, amountPaise: t.amountPaise },
              ] as const,
            ]
          : [],
      ),
    ),
    invoices: new Map([
      ...invoices.flatMap((i) =>
        i.providerPaymentId
          ? [
              [
                i.providerPaymentId,
                {
                  id: i.id,
                  bookedPaise: invoicePaid.get(`invoicepaid:${i.id}`) ?? null,
                },
              ] as const,
            ]
          : [],
      ),
      // An invoice paid again after a lost dispute has one receipt per capture, each with its own amount.
      ...[...receiptByRef].map(
        ([payId, r]) =>
          [payId, { id: r.invoiceId, bookedPaise: r.amountPaise }] as const,
      ),
    ]),
    refunds: new Map(
      refunds.map((r) => [
        r.refundId,
        // What left the gateway, whatever part of it our row booked.
        { id: r.id, amountPaise: gatewayRefundPaise(r) },
      ]),
    ),
    refundTopUps,
    refundJournals,
    disputes: new Map(
      disputes.map((d) => [
        d.disputeId,
        {
          id: d.id,
          amountPaise: d.amountPaise,
          explainedPaise: disputeExplained.get(d.id) ?? [],
        },
      ]),
    ),
    refundedTwice,
    refundPayments,
    parkedCaptures: new Map(
      parkedCaptures.map((c) => [
        c.gatewayPaymentId,
        { id: c.id, amountPaise: inrMinor(c.currency, c.amountMinor) },
      ]),
    ),
    parkedRefunds: new Map(
      parkedRefunds.map((r) => [
        r.gatewayRefundId,
        {
          id: r.id,
          amountPaise:
            r.status === "SUCCEEDED"
              ? inrMinor(r.parkedCapture.currency, r.amountMinor)
              : null,
        },
      ]),
    ),
    bookedFees: new Map(
      paymentIds.flatMap((id) => {
        const booked = fees.get(gatewayFeeKey(id));
        return booked === undefined ? [] : [[id, booked] as const];
      }),
    ),
  };
}

/** What a refund with no `Refund` row booked: its journal, and the part owed back by the gateway; null when neither is there. */
function bookedRefundPaise(
  lookups: PageLookups,
  journalKey: string,
  twicePaise: number,
): number | null {
  const journalPaise = lookups.refundJournals.get(journalKey);
  if (journalPaise === undefined && twicePaise === 0) return null;
  return (journalPaise ?? 0) + twicePaise;
}

/** Every figure the books hold for each dispute besides the disputed amount, so its adjustment lines read as explained. */
async function disputeFigures(
  disputes: {
    id: string;
    disputeId: string;
    paymentId: string | null;
    amountPaise: number;
    deductedAmountPaise: number | null;
    fees: { amountPaise: number }[];
  }[],
): Promise<Map<string, number[]>> {
  // The keys `raiseTakenTwice`, `raiseOverDeduction` and a receipt's loss book money taken twice under.
  const refsOf = (d: (typeof disputes)[number]) => ({
    twice: d.id,
    over: d.paymentId ? `${d.paymentId}:${d.disputeId}` : `${d.id}:over`,
  });
  const booked = await debitTotalsByKey(
    disputes.flatMap((d) => Object.values(refsOf(d))).map(gatewayReceivableKey),
  );
  return new Map(
    disputes.map((d) => {
      const refs = refsOf(d);
      const twice = booked.get(gatewayReceivableKey(refs.twice)) ?? 0;
      const over = booked.get(gatewayReceivableKey(refs.over)) ?? 0;
      return [
        d.id,
        [
          d.deductedAmountPaise ?? 0,
          ...d.fees.map((f) => f.amountPaise),
          twice,
          over,
          over > 0 ? d.amountPaise + over : 0,
        ].filter((paise) => paise > 0),
      ];
    }),
  );
}

/** What of each refund line is booked as owed back by the gateway, by `rfnd_` id. */
async function twiceRefunded(
  rows: ReconRow[],
  refundPayments: ReadonlyMap<string, string>,
): Promise<Map<string, number>> {
  const refs = rows.flatMap((r) => {
    if (r.type !== "refund") return [];
    const paymentId = r.payment_id && refundPayments.get(r.payment_id);
    return [
      {
        refundId: r.entity_id,
        key: gatewayReceivableKey(
          paymentId ? `${paymentId}:${r.entity_id}` : r.entity_id,
        ),
      },
    ];
  });
  const booked = await debitTotalsByKey(refs.map((r) => r.key));
  return new Map(refs.map((r) => [r.refundId, booked.get(r.key) ?? 0]));
}

function amountCheck(
  matchedKind: GatewaySettlementMatchKind,
  matchedId: string,
  linePaise: number,
  ourPaise: number | null,
): LineMatch {
  if (ourPaise === linePaise) {
    return { matchedKind, matchedId, status: "MATCHED", note: null };
  }
  return {
    matchedKind,
    matchedId,
    status: "AMOUNT_MISMATCH",
    note: `gateway ${linePaise} vs ours ${ourPaise ?? "unbooked"}`,
  };
}

/** Which of our rows a line is, and whether its amount agrees. Fee is checked separately. */
function matchLine(row: ReconRow, lookups: PageLookups): LineMatch {
  const unmatched: LineMatch = {
    matchedKind: "NONE",
    matchedId: null,
    status: "UNMATCHED",
    note: null,
  };
  if (row.type === "payment") {
    const payment = lookups.payments.get(row.entity_id);
    if (payment) {
      return amountCheck("PAYMENT", payment.id, row.amount, payment.amount);
    }
    const topUp = lookups.topUps.get(row.entity_id);
    if (topUp) {
      return amountCheck("TOPUP", topUp.id, row.amount, topUp.amountPaise);
    }
    const invoice = lookups.invoices.get(row.entity_id);
    if (invoice) {
      return amountCheck(
        "INVOICE",
        invoice.id,
        row.amount,
        invoice.bookedPaise,
      );
    }
    const parked = lookups.parkedCaptures.get(row.entity_id);
    if (parked) {
      return amountCheck(
        "PARKED_CAPTURE",
        parked.id,
        row.amount,
        parked.amountPaise,
      );
    }
    return unmatched;
  }
  if (row.type === "refund") {
    const refund = lookups.refunds.get(row.entity_id);
    if (refund) {
      return amountCheck("REFUND", refund.id, row.amount, refund.amountPaise);
    }
    const parkedRefund = lookups.parkedRefunds.get(row.entity_id);
    if (parkedRefund) {
      return amountCheck(
        "PARKED_CAPTURE_REFUND",
        parkedRefund.id,
        row.amount,
        parkedRefund.amountPaise,
      );
    }
    // Top-up and org-invoice refunds have no `Refund` row; their journal is the record.
    if (!row.payment_id) return unmatched;
    // The part the bank had already taken back is booked as owed by the gateway, not as a refund.
    const twicePaise = lookups.refundedTwice.get(row.entity_id) ?? 0;
    const topUp = lookups.refundTopUps.get(row.payment_id);
    if (topUp) {
      return amountCheck(
        "TOPUP",
        topUp.id,
        row.amount,
        bookedRefundPaise(lookups, topUpRefundKey(row.entity_id), twicePaise),
      );
    }
    const invoice = lookups.invoices.get(row.payment_id);
    if (invoice) {
      return amountCheck(
        "INVOICE",
        invoice.id,
        row.amount,
        bookedRefundPaise(lookups, invoiceRefundKey(row.entity_id), twicePaise),
      );
    }
    const paymentId = lookups.refundPayments.get(row.payment_id);
    if (paymentId && twicePaise > 0) {
      return amountCheck("PAYMENT", paymentId, row.amount, twicePaise);
    }
    return unmatched;
  }
  if (row.type === "adjustment" && row.dispute_id) {
    const dispute = lookups.disputes.get(row.dispute_id);
    if (!dispute) return unmatched;
    return amountCheck(
      "DISPUTE",
      dispute.id,
      row.amount,
      dispute.explainedPaise.includes(row.amount)
        ? row.amount
        : dispute.amountPaise,
    );
  }
  return unmatched;
}

function lineData(
  row: ReconRow,
  match: LineMatch,
): Prisma.GatewaySettlementLineCreateManyInput {
  return {
    provider: "RAZORPAY",
    entityId: row.entity_id,
    type: row.type,
    settlementId: row.settlement_id ?? null,
    settlementUtr: row.settlement_utr ?? null,
    settledAt:
      row.settled_at === null || row.settled_at === undefined
        ? null
        : new Date(row.settled_at * 1000),
    amountPaise: BigInt(row.amount),
    feePaise: BigInt(row.fee ?? 0),
    taxPaise: BigInt(row.tax ?? 0),
    debitPaise: BigInt(row.debit ?? 0),
    creditPaise: BigInt(row.credit ?? 0),
    orderId: row.order_id ?? null,
    paymentId: row.payment_id ?? null,
    disputeId: row.dispute_id ?? null,
    matchedKind: match.matchedKind,
    matchedId: match.matchedId,
    status: match.status,
    note: match.note,
  };
}

type RazorpayClient = NonNullable<ReturnType<typeof getRazorpayClient>>;

/** One page of a day's report: its valid rows in INR and not, and how many rows came and were rejected. */
async function fetchReconPage(
  client: RazorpayClient,
  day: IstDay,
  skip: number,
): Promise<{
  rows: ReconRow[];
  foreign: ForeignLine[];
  fetched: number;
  rejected: number;
}> {
  const raw: unknown = await withRazorpaySdkTimeout(
    "settlements.reports",
    () =>
      client.settlements.reports({
        year: day.year,
        month: day.month,
        day: day.day,
        count: PAGE_SIZE,
        skip,
      }),
    REPORT_TIMEOUT_MS,
  );
  const items = reconPageSchema.parse(raw).items;
  const rows: ReconRow[] = [];
  const foreign: ForeignLine[] = [];
  for (const item of items) {
    const row = reconRowSchema.safeParse(item);
    if (!row.success) continue;
    if (isInr(row.data)) {
      rows.push(row.data);
    } else {
      const { entity_id: entityId, settlement_id } = row.data;
      foreign.push({ entityId, settlementId: settlement_id ?? null });
    }
  }
  const rejected = items.length - rows.length - foreign.length;
  return { rows, foreign, fetched: items.length, rejected };
}

/** A payment line whose fee differs from the fee already booked for it. */
function feeChecked(
  row: ReconRow,
  match: LineMatch,
  booked: number | undefined,
): LineMatch {
  const linePaise = row.fee ?? 0;
  if (row.type !== "payment" || booked === undefined || booked === linePaise) {
    return match;
  }
  return {
    ...match,
    status: match.status === "MATCHED" ? "FEE_MISMATCH" : match.status,
    note: [match.note, `fee gateway ${linePaise} vs booked ${booked}`]
      .filter(Boolean)
      .join("; "),
  };
}

/**
 * Stores the page's rows in order, booking a missing payment fee from the line.
 * Stops at the deadline with a stored prefix; the day is then read again from its first page.
 */
async function storePage(
  rows: ReconRow[],
  isPastDeadline: () => boolean,
  result: SettlementReconResult,
): Promise<{ inserted: number; complete: boolean }> {
  const existing = await prisma.gatewaySettlementLine.findMany({
    where: {
      provider: "RAZORPAY",
      entityId: { in: rows.map((r) => r.entity_id) },
    },
    select: { entityId: true, type: true },
  });
  const seen = new Set(existing.map((e) => `${e.entityId}|${e.type}`));
  const lookups = await loadPageLookups(rows);
  const pending: Prisma.GatewaySettlementLineCreateManyInput[] = [];
  let complete = true;
  for (const row of rows) {
    if (seen.has(`${row.entity_id}|${row.type}`)) continue;
    let booked = lookups.bookedFees.get(row.entity_id);
    // A capture carries a fee, and so does an instant refund.
    const bearsFee = row.type === "payment" || row.type === "refund";
    if (bearsFee && booked === undefined && (row.fee ?? 0) > 0) {
      if (isPastDeadline()) {
        complete = false;
        break;
      }
      const fee = await postGatewayFee(prisma, {
        gatewayPaymentId: row.entity_id,
        feePaise: row.fee ?? 0,
        taxPaise: row.tax ?? 0,
      });
      // A fee another writer booked since the lookups stands, and is compared with the line.
      if (fee.created) result.feesPosted += 1;
      else if (fee.bookedFeePaise !== null) booked = fee.bookedFeePaise;
    }
    const match = feeChecked(row, matchLine(row, lookups), booked);
    pending.push(lineData(row, match));
    result.byStatus[match.status] += 1;
  }
  if (pending.length === 0) return { inserted: 0, complete };
  const { count } = await prisma.gatewaySettlementLine.createMany({
    data: pending,
    skipDuplicates: true,
  });
  return { inserted: count, complete };
}

/**
 * Reads a day's pages from `skip` until a short page. A read cut by the
 * deadline or the page bound is noted on the result and says where the next
 * run resumes.
 */
async function readDay(
  client: RazorpayClient,
  day: IstDay,
  skip: number,
  isPastDeadline: () => boolean,
  result: SettlementReconResult,
  findings: SettlementFindings,
  holdForeign: (findings: SettlementFindings) => Promise<void>,
): Promise<{ complete: boolean; nextSkip: number }> {
  let offset = skip;
  const cutBy = (bound: "report-pages" | "deadline") => {
    result.stoppedShort.push({
      bound,
      stage: "report",
      date: dayKey(day),
      reached: offset,
    });
    return { complete: false, nextSkip: offset };
  };
  for (let page = 0; page < MAX_PAGES_PER_DAY; page++) {
    if (isPastDeadline()) return cutBy("deadline");
    const { rows, foreign, fetched, rejected } = await fetchReconPage(
      client,
      day,
      offset,
    );
    result.fetched += fetched;
    result.rejectedRows += rejected;
    findings.foreignLines.push(...foreign);
    await holdForeign(findings);
    if (rows.length > 0) {
      const stored = await storePage(rows, isPastDeadline, result);
      result.inserted += stored.inserted;
      if (!stored.complete) return cutBy("deadline");
    }
    if (fetched < PAGE_SIZE) return { complete: true, nextSkip: 0 };
    offset += PAGE_SIZE;
  }
  return cutBy("report-pages");
}

/**
 * The first day not yet read: the day after the last day read in full; with
 * none read in full, the day a read was cut partway, else the day of the last
 * stored line. Never later than the day before yesterday.
 */
async function firstUnreadDay(
  read: IstDay | null,
  partial: IstDay | null,
  dayBefore: IstDay,
): Promise<IstDay> {
  if (read) return istDayFrom(read.end);
  if (partial && partial.start <= dayBefore.start) return partial;
  const last = await prisma.gatewaySettlementLine.findFirst({
    where: { provider: "RAZORPAY", settledAt: { not: null } },
    orderBy: { settledAt: "desc" },
    select: { settledAt: true },
  });
  const anchor = last?.settledAt ? istDayOf(last.settledAt) : null;
  return anchor && anchor.start < dayBefore.start ? anchor : dayBefore;
}

const UNRESOLVED_LINE_SELECT = {
  id: true,
  entityId: true,
  type: true,
  amountPaise: true,
  feePaise: true,
  paymentId: true,
  disputeId: true,
  matchedKind: true,
  matchedId: true,
  status: true,
  note: true,
} as const;

/** The next batch of unresolved lines after `after`, in id order. */
function unresolvedLinesAfter(after: string | null) {
  return prisma.gatewaySettlementLine.findMany({
    where: {
      provider: "RAZORPAY",
      status: { in: UNRESOLVED_STATUSES },
      ...(after === null ? {} : { id: { gt: after } }),
    },
    orderBy: { id: "asc" },
    take: REMATCH_BATCH,
    select: UNRESOLVED_LINE_SELECT,
  });
}

/**
 * Matches again the next batch of lines no earlier pass resolved. Returns the
 * line to go on after, or null once the last batch was reached.
 */
async function rematchUnresolved(
  after: string | null,
  result: SettlementReconResult,
): Promise<string | null> {
  let lines = await unresolvedLinesAfter(after);
  if (lines.length === 0 && after !== null) {
    lines = await unresolvedLinesAfter(null);
  }
  if (lines.length === 0) return null;
  const rows: ReconRow[] = lines.map((line) => ({
    entity_id: line.entityId,
    type: line.type,
    amount: sumPaise(line.amountPaise),
    fee: sumPaise(line.feePaise),
    payment_id: line.paymentId,
    dispute_id: line.disputeId,
  }));
  const lookups = await loadPageLookups(rows);
  for (const [index, line] of lines.entries()) {
    const row = rows[index];
    const next = feeChecked(
      row,
      matchLine(row, lookups),
      lookups.bookedFees.get(row.entity_id),
    );
    if (
      next.status === line.status &&
      next.matchedKind === line.matchedKind &&
      next.matchedId === line.matchedId &&
      next.note === line.note
    ) {
      continue;
    }
    const moved = await prisma.gatewaySettlementLine.updateMany({
      where: { id: line.id, status: line.status },
      data: {
        matchedKind: next.matchedKind,
        matchedId: next.matchedId,
        status: next.status,
        note: next.note,
      },
    });
    result.rematched += moved.count;
  }
  return lines.length < REMATCH_BATCH ? null : lines[lines.length - 1].id;
}

/** The settlement entity's amount in paise, or null when it cannot be read. */
async function fetchSettlementAmount(
  client: RazorpayClient,
  settlementId: string,
): Promise<number | null> {
  try {
    const raw: unknown = await withRazorpaySdkTimeout("settlements.fetch", () =>
      client.settlements.fetch(settlementId),
    );
    const entity = settlementEntitySchema.safeParse(raw);
    return entity.success &&
      entity.data.id === settlementId &&
      isInr(entity.data)
      ? entity.data.amount
      : null;
  } catch (error) {
    console.warn(
      `Could not read settlement ${settlementId}:`,
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

interface SettlementPass {
  finished: boolean;
  /** The settlement to go on after when the pass was cut. */
  after: string | null;
  /** The cohort's settlements still unposted. */
  open: Set<string>;
  /** The `foreignIds` whose journal an operator has posted. */
  foreignPosted: string[];
}

/**
 * Posts one `settlement:<id>` journal for each settlement in the cohort whose
 * stored lines add up to the settlement entity's amount; any other settlement
 * is held, as is every one of `foreignIds`, which has a line not in INR. One whose
 * lines net to zero is resolved without a journal only when the entity's amount
 * is zero too. The cohort is the settlements with a line in the window, plus the
 * `retryIds` and `foreignIds` with all their lines. Unposted settlements are
 * examined in id order after `after`, a bounded number a run. A journal already
 * posted is only compared with its lines. A pass cut short is noted on the
 * result under `date`.
 */
async function postSettlementJournals(
  client: RazorpayClient,
  window: { gte: Date; lt: Date },
  after: string | null,
  isPastDeadline: () => boolean,
  result: SettlementReconResult,
  findings: SettlementFindings,
  options: {
    date?: string;
    retryIds?: readonly string[];
    foreignIds?: readonly string[];
  } = {},
): Promise<SettlementPass> {
  const { date, retryIds = [], foreignIds = [] } = options;
  const cohortIds = [...retryIds, ...foreignIds];
  const groups = await prisma.gatewaySettlementLine.groupBy({
    by: ["settlementId"],
    where: {
      provider: "RAZORPAY",
      settlementId: { not: null },
      OR: [
        { settledAt: window },
        ...(cohortIds.length > 0 ? [{ settlementId: { in: cohortIds } }] : []),
      ],
    },
    _sum: { creditPaise: true, debitPaise: true },
    _min: { settledAt: true },
  });
  const nets = groups
    .flatMap((g) =>
      g.settlementId
        ? [
            {
              settlementId: g.settlementId,
              net: sumPaise(g._sum.creditPaise) - sumPaise(g._sum.debitPaise),
              oldestLineAt: g._min.settledAt,
            },
          ]
        : [],
    )
    // Code-unit order, so the cursor compares the same way in every run.
    .sort(
      (a, b) =>
        Number(a.settlementId > b.settlementId) -
        Number(a.settlementId < b.settlementId),
    );
  const open = new Set<string>();
  const posted = await cashMovementByKey(
    [...nets.map((n) => n.settlementId), ...foreignIds].map(
      (id) => `settlement:${id}`,
    ),
  );
  const passed = (finished: boolean, resumeAfter: string | null) => ({
    finished,
    after: resumeAfter,
    open,
    foreignPosted: foreignIds.filter((id) => posted.has(`settlement:${id}`)),
  });
  // Unposted settlements stay open until posted, or until the gateway confirms a zero net.
  for (const { settlementId } of nets) {
    if (!posted.has(`settlement:${settlementId}`)) open.add(settlementId);
  }
  // One with no stored line of its own is in no group.
  for (const settlementId of foreignIds) {
    if (posted.has(`settlement:${settlementId}`)) continue;
    if (nets.some((n) => n.settlementId === settlementId)) continue;
    findings.held.push({
      settlementId,
      linesNetPaise: 0,
      settlementAmountPaise: null,
      oldestLineAt: null,
    });
  }
  let fetched = 0;
  let last = after;
  for (const { settlementId, net, oldestLineAt } of nets) {
    const key = `settlement:${settlementId}`;
    const postedCashPaise = posted.get(key);
    if (postedCashPaise !== undefined) {
      // Signed, so a journal into cash never matches lines that net out of it.
      if (postedCashPaise !== net) {
        findings.postedMismatches.push({
          settlementId,
          postedCashPaise,
          linesNetPaise: net,
        });
      }
      continue;
    }
    if (foreignIds.includes(settlementId)) {
      findings.held.push({
        settlementId,
        linesNetPaise: net,
        settlementAmountPaise: null,
        oldestLineAt,
      });
      continue;
    }
    if (after !== null && settlementId <= after) continue;
    const capped = fetched >= MAX_SETTLEMENTS_PER_RUN;
    if (capped || isPastDeadline()) {
      result.stoppedShort.push({
        bound: capped ? "settlement-reads" : "deadline",
        stage: "settlements",
        ...(date === undefined ? {} : { date }),
        reached: fetched,
        after: last,
      });
      return passed(false, last);
    }
    fetched += 1;
    last = settlementId;
    const settlementAmountPaise = await fetchSettlementAmount(
      client,
      settlementId,
    );
    if (settlementAmountPaise !== net) {
      findings.held.push({
        settlementId,
        linesNetPaise: net,
        settlementAmountPaise,
        oldestLineAt,
      });
      continue;
    }
    // Lines that net to zero against a settlement of zero move no cash: no journal.
    if (net === 0) {
      open.delete(settlementId);
      continue;
    }
    const toCash = net > 0;
    await postLedgerTxn(prisma, {
      idempotencyKey: key,
      kind: "GATEWAY_SETTLEMENT",
      description: `Razorpay settlement ${settlementId}`,
      postings: [
        {
          account: toCash ? { kind: "CASH" } : gatewayCashAccount(),
          direction: "DEBIT",
          amountPaise: Math.abs(net),
        },
        {
          account: toCash ? gatewayCashAccount() : { kind: "CASH" },
          direction: "CREDIT",
          amountPaise: Math.abs(net),
        },
      ],
    });
    result.settlementsPosted += 1;
    open.delete(settlementId);
  }
  return passed(true, null);
}

function emptyResult(): SettlementReconResult {
  return {
    success: true,
    fetched: 0,
    inserted: 0,
    feesPosted: 0,
    settlementsPosted: 0,
    rejectedRows: 0,
    foreignLines: 0,
    rematched: 0,
    settlementsHeld: 0,
    postedMismatches: 0,
    daysBehind: 0,
    failedDays: [],
    stoppedShort: [],
    done: false,
    byStatus: { MATCHED: 0, AMOUNT_MISMATCH: 0, FEE_MISMATCH: 0, UNMATCHED: 0 },
  };
}

/** Each report row not in INR once, though a day may be read twice in a run. */
const foreignEntityIds = (findings: SettlementFindings): string[] => [
  ...new Set(findings.foreignLines.map((line) => line.entityId)),
];

/** The settlements on record with a line not in INR, and those of this run's rows. */
const foreignSettlementIds = (
  state: Continuation,
  findings: SettlementFindings,
): string[] => [
  ...new Set([
    ...state.settle.foreign,
    ...findings.foreignLines.flatMap((line) => line.settlementId ?? []),
  ]),
];

/**
 * Adds a settlement with a line not in INR to the stored continuation before any of its
 * INR lines is stored, so a run that fails later still leaves it held.
 */
function foreignHold(
  stored: Continuation,
  saveCheckpoint: CronLease["saveCheckpoint"],
): (findings: SettlementFindings) => Promise<void> {
  const before = structuredClone(stored);
  let known = before.settle.foreign.length;
  return async (findings) => {
    const foreign = foreignSettlementIds(before, findings);
    if (foreign.length === known) return;
    await saveCheckpoint(
      JSON.stringify({ ...before, settle: { ...before.settle, foreign } }),
    );
    known = foreign.length;
  };
}

interface RunOutput {
  result: SettlementReconResult;
  findings: SettlementFindings;
}

/**
 * A manual run of one IST day: reads it from the report row `from.skip` and examines its settlements
 * after `from.after`, both from the start by default. It keeps no position of its own: a run cut by a
 * bound answers `done: false` with `resume`, the query that goes on from there. It writes the
 * continuation record only to add a settlement it found with a line not in INR.
 */
async function reconcileOneDay(
  client: RazorpayClient,
  day: IstDay,
  from: ManualResume | undefined,
  isPastDeadline: () => boolean,
  saveCheckpoint: CronLease["saveCheckpoint"],
): Promise<RunOutput> {
  const result = emptyResult();
  const findings = noFindings();
  const state = await readContinuation();
  const after = from && "after" in from ? from.after : null;
  // Going on after a settlement means the report was read in full by the run that stopped.
  const read =
    after === null
      ? await readDay(
          client,
          day,
          from && "skip" in from ? from.skip : 0,
          isPastDeadline,
          result,
          findings,
          foreignHold(state, saveCheckpoint),
        )
      : { complete: true, nextSkip: 0 };
  if (!read.complete) result.resume = { skip: read.nextSkip };
  result.foreignLines = foreignEntityIds(findings).length;
  const foreign = foreignSettlementIds(state, findings);
  if (foreign.length > state.settle.foreign.length) {
    state.settle.foreign = foreign;
    result.checkpoint = JSON.stringify(state);
  }
  if (read.complete && isPastDeadline()) {
    result.stoppedShort.push({
      bound: "deadline",
      stage: "settlements",
      date: dayKey(day),
      reached: 0,
    });
    result.resume = { after: after ?? "" };
  }
  if (isPastDeadline()) return { result, findings };
  await rematchUnresolved(null, result);
  if (read.complete) {
    const examined = await postSettlementJournals(
      client,
      { gte: day.start, lt: day.end },
      after,
      isPastDeadline,
      result,
      findings,
      { date: dayKey(day), foreignIds: foreign },
    );
    result.done = examined.finished;
    if (!examined.finished) result.resume = { after: examined.after ?? "" };
  }
  result.settlementsHeld = findings.held.length;
  result.postedMismatches = findings.postedMismatches.length;
  return { result, findings };
}

/**
 * The scheduled walk: one earlier failed date, then unread days, then the last
 * two days again, then the later passes.
 */
async function reconcileFromContinuation(
  client: RazorpayClient,
  now: Date,
  isPastDeadline: () => boolean,
  saveCheckpoint: CronLease["saveCheckpoint"],
): Promise<RunOutput> {
  const result = emptyResult();
  const findings = noFindings();
  const state = await readContinuation();
  const holdForeign = foreignHold(state, saveCheckpoint);
  const yesterday = istDayOf(new Date(now.getTime() - DAY_MS));
  const dayBefore = istDayFrom(new Date(yesterday.start.getTime() - DAY_MS));
  const readBefore = state.read ? dayFromKey(state.read) : null;
  const firstUnread = await firstUnreadDay(
    readBefore,
    state.day ? dayFromKey(state.day.key) : null,
    dayBefore,
  );

  // A date whose report throws is noted and never ends the run.
  const readSafely = async (day: IstDay, skip: number) => {
    try {
      return await readDay(
        client,
        day,
        skip,
        isPastDeadline,
        result,
        findings,
        holdForeign,
      );
    } catch (error) {
      findings.reportFailures.push({
        date: dayKey(day),
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };
  const completed: IstDay[] = [];

  // One date that failed earlier is tried again first, from the page its last retry reached; until a
  // retry reads it to its end it goes to the back, so a date longer than one run can read still finishes.
  const retryKey = state.failedDays[0];
  const retryDay = retryKey === undefined ? null : dayFromKey(retryKey);
  const failedSkips = new Map(state.failedSkips.map((f) => [f.key, f.skip]));
  if (retryKey !== undefined) {
    state.failedDays = state.failedDays.slice(1);
    const outcome = retryDay
      ? await readSafely(retryDay, failedSkips.get(retryKey) ?? 0)
      : null;
    if (retryDay && outcome?.complete) {
      completed.push(retryDay);
      failedSkips.delete(retryKey);
    } else if (retryDay) {
      state.failedDays.push(retryKey);
      if (outcome) failedSkips.set(retryKey, outcome.nextSkip);
    }
  }

  let read = readBefore;
  let cut = false;
  let passedOver = false;
  for (
    let day = firstUnread, count = 0;
    day.start <= yesterday.start && count < MAX_DAYS_PER_RUN;
    day = istDayFrom(day.end), count++
  ) {
    const skip = state.day?.key === dayKey(day) ? state.day.skip : 0;
    const outcome = await readSafely(day, skip);
    if (outcome === null) {
      // One failing date a run is passed over for a later retry; a second
      // one, or a full list, stops the walk at that date.
      const listFull = state.failedDays.length >= MAX_FAILED_DAYS;
      if (passedOver || listFull) {
        if (listFull) {
          result.stoppedShort.push({
            bound: "failed-days",
            stage: "report",
            date: dayKey(day),
            reached: state.failedDays.length,
          });
        }
        cut = true;
        break;
      }
      passedOver = true;
      state.failedDays.push(dayKey(day));
      read = day;
      state.read = dayKey(day);
      state.day = null;
      continue;
    }
    if (!outcome.complete) {
      state.day = { key: dayKey(day), skip: outcome.nextSkip };
      cut = true;
      break;
    }
    read = day;
    completed.push(day);
    state.read = dayKey(day);
    state.day = null;
  }

  const nextUnread = read ? read.end : firstUnread.start;
  result.daysBehind = Math.max(
    0,
    Math.round((yesterday.end.getTime() - nextUnread.getTime()) / DAY_MS),
  );

  // Late rows: the last two days are read again once nothing older is unread.
  // A re-read cut short resumes at its page next run, and the other day is still read.
  const recent = [dayBefore, yesterday];
  const rereadFrom = new Map(
    state.reread
      .filter((r) => recent.some((day) => dayKey(day) === r.key))
      .map((r) => [r.key, r.skip]),
  );
  if (!cut && result.daysBehind === 0 && readBefore) {
    for (const day of recent) {
      if (day.start > readBefore.start) continue;
      const key = dayKey(day);
      const again = await readSafely(day, rereadFrom.get(key) ?? 0);
      if (again?.complete) rereadFrom.delete(key);
      else if (again) rereadFrom.set(key, again.nextSkip);
    }
  }
  state.reread = [...rereadFrom].map(([key, skip]) => ({ key, skip }));
  const firstCompleted = completed.reduce<IstDay | null>(
    (first, day) => (!first || day.start < first.start ? day : first),
    null,
  );

  // A day read in this run stays in the cohort until a full pass has covered
  // it, whatever its age: the lookback moves on between runs.
  const lookbackStart = now.getTime() - SETTLEMENT_LOOKBACK_DAYS * DAY_MS;
  if (firstCompleted) {
    const from = state.settle.from ? dayFromKey(state.settle.from) : null;
    if (!from || firstCompleted.start < from.start) {
      state.settle.from = dayKey(firstCompleted);
    }
    if (state.settle.after !== null) state.settle.stale = true;
  }

  result.foreignLines = foreignEntityIds(findings).length;
  const foreign = foreignSettlementIds(state, findings);
  state.settle.foreign = foreign;

  let examined = false;
  if (!isPastDeadline()) {
    state.rematchAfter = await rematchUnresolved(state.rematchAfter, result);
    if (read) {
      const from = state.settle.from ? dayFromKey(state.settle.from) : null;
      const pass = await postSettlementJournals(
        client,
        {
          gte: new Date(
            Math.min(lookbackStart, from?.start.getTime() ?? lookbackStart),
          ),
          lt: read.end,
        },
        state.settle.after,
        isPastDeadline,
        result,
        findings,
        { retryIds: state.settle.held, foreignIds: foreign },
      );
      state.settle.after = pass.after;
      state.settle.foreign = state.settle.foreign.filter(
        (id) => !pass.foreignPosted.includes(id),
      );
      // A held settlement at or beyond the lookback's far edge stays in the
      // cohort by id until it is posted; one that resolved, or lost its lines, leaves.
      const kept = new Set(state.settle.held.filter((id) => pass.open.has(id)));
      const leavingBefore = lookbackStart + HELD_RETRY_MARGIN_DAYS * DAY_MS;
      for (const held of findings.held) {
        // `settle.foreign` already keeps its own in the cohort.
        if (foreign.includes(held.settlementId)) continue;
        if (kept.has(held.settlementId)) continue;
        if (held.oldestLineAt && held.oldestLineAt.getTime() >= leavingBefore) {
          continue;
        }
        if (kept.size >= MAX_HELD_RETRIES) {
          result.stoppedShort.push({
            bound: "held-retries",
            stage: "settlements",
            reached: kept.size,
            after: held.settlementId,
          });
          continue;
        }
        kept.add(held.settlementId);
      }
      state.settle.held = [...kept].sort(
        (a, b) => Number(a > b) - Number(a < b),
      );
      if (pass.finished) {
        // Days read while this pass was under way wait for the next one.
        if (state.settle.stale) state.settle.stale = false;
        else state.settle.from = null;
      }
      examined = pass.finished;
    } else {
      examined = true;
    }
  }

  state.failedSkips = [...failedSkips]
    .filter(([key]) => state.failedDays.includes(key))
    .map(([key, skip]) => ({ key, skip }));
  result.failedDays = [
    ...new Set([
      ...state.failedDays,
      ...findings.reportFailures.map((failure) => failure.date),
    ]),
  ];
  result.done =
    result.daysBehind === 0 && examined && result.failedDays.length === 0;
  result.checkpoint = JSON.stringify(state);
  result.settlementsHeld = findings.held.length;
  result.postedMismatches = findings.postedMismatches.length;
  return { result, findings };
}

async function reconcileGatewaySettlements(
  now: Date,
  startedAt: number,
  manual: { day: IstDay; from?: ManualResume } | null,
  { signal, saveCheckpoint }: CronLease,
): Promise<RunOutput> {
  const client = getRazorpayClient();
  if (!client) {
    return {
      result: {
        ...emptyResult(),
        skipped: "RAZORPAY_KEY_ID or RAZORPAY_SECRET not configured",
        done: true,
      },
      findings: noFindings(),
    };
  }
  const isPastDeadline = untilAborted(startDeadline(startedAt), signal);
  return manual
    ? reconcileOneDay(
        client,
        manual.day,
        manual.from,
        isPastDeadline,
        saveCheckpoint,
      )
    : reconcileFromContinuation(client, now, isPastDeadline, saveCheckpoint);
}

/** Reports once per run, and only when a line disagrees with our books. */
function reportMismatches(result: SettlementReconResult): void {
  const { AMOUNT_MISMATCH, FEE_MISMATCH, UNMATCHED } = result.byStatus;
  if (AMOUNT_MISMATCH + FEE_MISMATCH + UNMATCHED === 0) return;
  reportSentryMessage("Razorpay settlement lines disagree with the books", {
    subsystem: "payments",
    op: RECONCILE_GATEWAY_SETTLEMENTS_JOB,
    level: "warning",
    extra: { ...result.byStatus },
    fingerprint: [RECONCILE_GATEWAY_SETTLEMENTS_JOB, "mismatch"],
  });
}

/** Once per run: rejected rows, bounds that cut the run, settlements held back, and posted journals that differ from their lines. */
async function reportSettlementFindings(
  result: SettlementReconResult,
  findings: SettlementFindings,
): Promise<void> {
  // The deadline is the run's time budget and resumes by itself; a count bound is recorded.
  const bounded = result.stoppedShort.filter((s) => s.bound !== "deadline");
  if (bounded.length > 0) {
    await reportStandingFinding({
      key: `${RECONCILE_GATEWAY_SETTLEMENTS_JOB}:stopped-short`,
      ids: bounded.map((s) => `${s.bound}:${s.date ?? "cohort"}`),
      message: `Razorpay settlement reconciliation stopped at a bound: ${bounded
        .map(
          (s) =>
            `${s.bound}${s.date ? ` on ${s.date}` : ""} after ${s.reached} ${s.stage === "report" ? "report rows" : "settlements"}`,
        )
        .join("; ")}`,
    });
  }
  if (result.rejectedRows > 0) {
    reportSentryMessage(
      `Razorpay settlement report: ${result.rejectedRows} row(s) failed validation and were not stored`,
      {
        subsystem: "payments",
        op: RECONCILE_GATEWAY_SETTLEMENTS_JOB,
        level: "error",
        extra: { rejectedRows: result.rejectedRows },
        fingerprint: [RECONCILE_GATEWAY_SETTLEMENTS_JOB, "rejected-rows"],
      },
    );
  }
  if (findings.foreignLines.length > 0) {
    const ids = foreignEntityIds(findings);
    const message = `Razorpay settlement report: ${ids.length} line(s) not in INR, so no fee was booked and no line stored for them; their settlements stay open until a hand journal closes them`;
    await reportStandingFinding(
      {
        key: `${RECONCILE_GATEWAY_SETTLEMENTS_JOB}:foreign-lines`,
        ids,
        message,
      },
      () =>
        reportSentryMessage(message, {
          subsystem: "payments",
          op: RECONCILE_GATEWAY_SETTLEMENTS_JOB,
          level: "error",
          extra: { lines: findings.foreignLines.slice(0, 20) },
          fingerprint: [RECONCILE_GATEWAY_SETTLEMENTS_JOB, "foreign-lines"],
        }),
    );
  }
  if (findings.reportFailures.length > 0) {
    const message = `Razorpay settlement report could not be read for ${findings.reportFailures.length} date(s): ${findings.reportFailures
      .map((failure) => `${failure.date} (${failure.message})`)
      .join("; ")}; each stays in line for a retry`;
    await reportStandingFinding(
      {
        key: `${RECONCILE_GATEWAY_SETTLEMENTS_JOB}:report-failed`,
        ids: findings.reportFailures.map((failure) => failure.date),
        message,
      },
      () =>
        reportSentryMessage(message, {
          subsystem: "payments",
          op: RECONCILE_GATEWAY_SETTLEMENTS_JOB,
          level: "error",
          extra: { failures: findings.reportFailures },
          fingerprint: [RECONCILE_GATEWAY_SETTLEMENTS_JOB, "report-failed"],
        }),
    );
  }
  if (findings.held.length > 0) {
    const message = `${findings.held.length} Razorpay settlement(s) not booked: the stored lines do not add up to the settlement amount, or one of its lines is not in INR`;
    await reportStandingFinding(
      {
        key: `${RECONCILE_GATEWAY_SETTLEMENTS_JOB}:held`,
        ids: findings.held.map((h) => h.settlementId),
        message,
      },
      () =>
        reportSentryMessage(message, {
          subsystem: "payments",
          op: RECONCILE_GATEWAY_SETTLEMENTS_JOB,
          level: "warning",
          extra: { held: findings.held.slice(0, 20) },
          fingerprint: [RECONCILE_GATEWAY_SETTLEMENTS_JOB, "held"],
        }),
    );
  }
  if (findings.postedMismatches.length > 0) {
    const message = `${findings.postedMismatches.length} posted Razorpay settlement journal(s) differ in amount or direction from their stored lines (${findings.postedMismatches
      .slice(0, 5)
      .map(
        (m) =>
          `${m.settlementId}: journal ${m.postedCashPaise} into cash, lines ${m.linesNetPaise}`,
      )
      .join("; ")}); the ledger is immutable, so correct by a hand journal`;
    await reportStandingFinding(
      {
        key: `${RECONCILE_GATEWAY_SETTLEMENTS_JOB}:posted-differs`,
        ids: findings.postedMismatches.map((m) => m.settlementId),
        message,
      },
      () =>
        reportSentryMessage(message, {
          subsystem: "payments",
          op: RECONCILE_GATEWAY_SETTLEMENTS_JOB,
          level: "error",
          extra: { posted: findings.postedMismatches.slice(0, 20) },
          fingerprint: [RECONCILE_GATEWAY_SETTLEMENTS_JOB, "posted-differs"],
        }),
    );
  }
}

/**
 * `startedAt` is when the request reached the route, so the drain deadline
 * counts the cold boot. `date` (YYYY-MM-DD, an IST day before today) reads that
 * one day from its first page and keeps no position.
 */
export async function runReconcileGatewaySettlements(
  startedAt: number = Date.now(),
  now: Date = new Date(startedAt),
  options: { date?: string; from?: ManualResume } = {},
): Promise<SettlementReconResult> {
  let manual: { day: IstDay; from?: ManualResume } | null = null;
  if (options.date !== undefined) {
    const day = dayFromKey(options.date);
    if (!day || day.end.getTime() > istDayOf(now).start.getTime()) {
      throw new InvalidDateParamError();
    }
    manual = { day, from: options.from };
  } else if (options.from !== undefined) {
    // A resume names a place in one date's run; the scheduled walk keeps its own.
    throw new InvalidResumeParamError();
  }
  // The lock records the checkpoint from the result it is handed. The run reports inside it: a run that
  // loses its lease still stored its lines, and later runs skip stored lines, so only this run can report them.
  return withCronLock(
    "reconcile-gateway-settlements",
    { failMode: "closed" },
    async (lease) => {
      const run = await reconcileGatewaySettlements(
        now,
        startedAt,
        manual,
        lease,
      );
      reportMismatches(run.result);
      await reportSettlementFindings(run.result, run.findings);
      return run.result;
    },
  );
}
