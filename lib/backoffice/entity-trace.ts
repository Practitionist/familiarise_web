import type { Prisma } from "@prisma/client";
import { REFUND_NEEDS_SUPPORT_PREFIX } from "@/lib/payments/operations/refund-owed";
import { OWED_ALREADY_HELD_PREFIX } from "@/lib/payments/operations/top-up-record";
import prisma from "@/lib/prisma";
import {
  getBookingTimeline,
  type BookingTimelineEntry,
} from "@/lib/data/booking-history";
import {
  ledgerAccountLabel,
  paymentGatewayLabel,
} from "@/lib/labels/money-labels";
import {
  cancellationReasonLabel,
  refundReasonLabel,
} from "@/lib/novu/humanize";
import { sentrySearchHref } from "@/lib/observability/sentry-issues";
import { formatCurrencyAmount } from "@/utils/formatting";
import { formatOperatorInstant } from "@/lib/time/operator-zone";
import { humanizeEnum } from "@/lib/ui/tone";
import { unappliedCaptureKey } from "@/lib/payments/webhooks/unapplied-capture";
import { readableCaseEvent } from "@/lib/support/case-event-copy";
import {
  TRACE_SOURCES,
  type EntityTrace,
  type TraceCandidates,
  type TraceRow,
  type TraceSource,
  type TraceSourceReport,
} from "./entity-trace-types";
import { isId } from "@/schemas/common/id";
import { normaliseLookupQuery } from "@/lib/backoffice/lookup-query";
import { readCreditedSettlements } from "@/lib/payments/billing/invoice-balance";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { invoiceNumberText } from "@/lib/payments/billing/draft-number";

export type {
  EntityTrace,
  TraceCandidates,
  TraceRow,
} from "./entity-trace-types";

/**
 * One payment's or booking's whole life as a single read-only timeline. One
 * bounded query per source, run in sequence (PG_POOL_MAX=1), each reading one
 * row over its cap so a cut is measured; a failed source is reported, not fatal.
 */

export const TRACE_ROW_CAP = 50;
/** Payments read for one booking, and per user in the picker. */
export const TRACE_PAYMENT_CAP = 20;
const CASE_CAP = 10;
const CASE_EVENT_CAP = 30;

const SOURCE_RANK = new Map<TraceSource, number>(
  TRACE_SOURCES.map((source, i) => [source, i]),
);

/** Oldest first; equal instants order by source, then key; duplicate keys collapse. */
export function mergeTimeline(rows: readonly TraceRow[]): TraceRow[] {
  const byKey = new Map<string, TraceRow>();
  for (const row of rows) {
    if (Number.isNaN(Date.parse(row.at))) continue;
    if (!byKey.has(row.key)) byKey.set(row.key, row);
  }
  return [...byKey.values()].sort((a, b) => {
    const delta = Date.parse(a.at) - Date.parse(b.at);
    if (delta !== 0) return delta;
    const rank =
      (SOURCE_RANK.get(a.source) ?? 0) - (SOURCE_RANK.get(b.source) ?? 0);
    if (rank !== 0) return rank;
    if (a.key < b.key) return -1;
    return a.key > b.key ? 1 : 0;
  });
}

type RowInput = Partial<Pick<TraceRow, "currency" | "actor" | "detail">> & {
  status: string;
  amountPaise?: number | bigint | null;
};

function makeRow(
  source: TraceSource,
  entityId: string,
  event: string,
  at: Date | null | undefined,
  input: RowInput,
): TraceRow[] {
  if (!at) return [];
  return [
    {
      key: `${source}:${entityId}:${event}`,
      at: at.toISOString(),
      source,
      status: input.status,
      amountPaise:
        input.amountPaise === null || input.amountPaise === undefined
          ? null
          : Number(input.amountPaise),
      currency: input.currency ?? null,
      actor: input.actor ?? null,
      detail: input.detail ?? null,
      entityId,
      sentryHref: sentrySearchHref(entityId),
    },
  ];
}

/** An enum value as words inside a sentence: "PENDING_REVIEW" → "pending review"; acronyms stay. */
export function enumWords(value: string | null | undefined): string {
  return humanizeEnum(value)
    .split(" ")
    .map((word) =>
      word.length > 1 && word === word.toUpperCase()
        ? word
        : word.toLowerCase(),
    )
    .join(" ");
}

/** "Reschedule request: pending review → declined". */
export function bookingStepLabel(
  entity: string,
  from: string | null | undefined,
  to: string,
): string {
  const move = from ? `${enumWords(from)} → ${enumWords(to)}` : enumWords(to);
  const name = enumWords(entity);
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}: ${move}`;
}

const join = (parts: (string | null | undefined | false)[]) =>
  parts.filter(Boolean).join(" · ") || null;

const REASON_CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
/** History reasons the booking writers store as codes (`HOST_CANCELLED_SESSION_REASON` among them). */
const HISTORY_REASON_LABEL: Record<string, string> = {
  HOST_CANCELLED_SESSION: "Host cancelled the session",
};
const capitalise = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

/** Whose share an earnings row is, in words. */
const EARNING_ROLE_LABEL: Record<string, string> = {
  OWNER: "Expert",
  COLLABORATOR: "Collaborator",
};
const shareOf = (role: string) =>
  EARNING_ROLE_LABEL[role] ?? capitalise(enumWords(role));

/** A stored reason in words: a code becomes its label, free text passes through. */
export function traceReason(reason: string | null | undefined): string | null {
  const raw = reason?.trim();
  if (!raw) return null;
  if (Object.hasOwn(HISTORY_REASON_LABEL, raw))
    return HISTORY_REASON_LABEL[raw];
  if (!REASON_CODE.test(raw)) return raw;
  const label = cancellationReasonLabel(raw);
  return label === raw ? capitalise(enumWords(raw)) : capitalise(label);
}

/** A refund's reason in words, as the refund notices word it. */
function refundReasonText(reason: string | null): string | null {
  if (!reason) return null;
  return REASON_CODE.test(reason.trim())
    ? traceReason(reason)
    : (refundReasonLabel(reason) ?? null);
}

/** One timeline entry as a trace step; a proposal says it was proposed and where it stands now. */
export function bookingTraceStep(entry: BookingTimelineEntry): {
  status: string;
  detail: string | null;
} {
  if (entry.kind === "reschedule") {
    return {
      status: "Reschedule proposed",
      detail: join([
        traceReason(entry.reason),
        entry.outcome && `now ${enumWords(entry.outcome)}`,
      ]),
    };
  }
  return {
    status: bookingStepLabel(entry.entity, entry.from, entry.to),
    detail: traceReason(entry.reason),
  };
}

class TraceCollector {
  readonly rows: TraceRow[] = [];
  private readonly reports = new Map<TraceSource, TraceSourceReport>();

  private report(source: TraceSource): TraceSourceReport {
    let r = this.reports.get(source);
    if (!r) {
      r = { source, rows: 0, truncated: false, failed: false };
      this.reports.set(source, r);
    }
    return r;
  }

  add(source: TraceSource, rows: TraceRow[], truncated = false) {
    const r = this.report(source);
    r.rows += rows.length;
    r.truncated ||= truncated;
    this.rows.push(...rows);
  }

  /** A nested relation read with `take: cap + 1`: keeps `cap` items and records a cut. */
  addCapped<T>(
    source: TraceSource,
    items: readonly T[],
    cap: number,
    toRows: (kept: T[]) => TraceRow[],
  ): T[] {
    const kept = items.slice(0, cap);
    this.add(source, toRows(kept), items.length > cap);
    return kept;
  }

  /** One read: keeps the first `cap` items, records a cut, and survives a failure. */
  async read<T>(
    source: TraceSource,
    cap: number,
    query: () => Promise<T[]>,
    toRows: (item: T) => TraceRow[],
  ): Promise<T[]> {
    try {
      const items = await query();
      const kept = items.slice(0, cap);
      this.add(source, kept.flatMap(toRows), items.length > cap);
      return kept;
    } catch (err) {
      this.fail(source, err);
      return [];
    }
  }

  fail(source: TraceSource, err: unknown) {
    console.warn(
      `[entity-trace] ${source} read failed:`,
      err instanceof Error ? err.message : String(err),
    );
    this.report(source).failed = true;
  }

  sourceReports(): TraceSourceReport[] {
    return TRACE_SOURCES.map(
      (source) =>
        this.reports.get(source) ?? {
          source,
          rows: 0,
          truncated: false,
          failed: false,
        },
    );
  }
}

const PAYMENT_SELECT = {
  id: true,
  amountPaise: true,
  paymentStatus: true,
  paymentGateway: true,
  paymentMethod: true,
  paymentIntent: true,
  gatewayPaymentId: true,
  userId: true,
  appointmentId: true,
  organizationId: true,
  hostOrganizationId: true,
  billableToOrgInvoiceId: true,
  parentPaymentId: true,
  refundOwedPaise: true,
  refundOwedReason: true,
  refundOwedAt: true,
  capturedAt: true,
  lastReconciledAt: true,
  deletedAt: true,
  createdAt: true,
  updatedAt: true,
  user: { select: { id: true, name: true, email: true } },
} as const;

/** A payment with the side charges hanging off it, as a trace opened by a payment reads them. */
function findPaymentRoot(where: Prisma.PaymentWhereUniqueInput) {
  return prisma.payment.findUnique({
    where,
    select: {
      ...PAYMENT_SELECT,
      childPayments: {
        select: PAYMENT_SELECT,
        orderBy: { createdAt: "desc" },
        take: TRACE_PAYMENT_CAP + 1,
      },
    },
    relationLoadStrategy: "join",
  });
}

type RootPayment = Omit<
  NonNullable<Awaited<ReturnType<typeof findPaymentRoot>>>,
  "childPayments"
>;

interface RootPayments {
  /** The id the trace names: the payment's own id for a payment opened by its order id. */
  id: string;
  appointmentId: string | null;
  payments: RootPayment[];
  cap: number;
  /** The parked capture the trace was opened by; null for a trace opened by a payment or a booking. */
  parkedGatewayPaymentId: string | null;
}

async function readPaymentRoot(
  where: Prisma.PaymentWhereUniqueInput,
): Promise<RootPayments | null> {
  const payment = await findPaymentRoot(where);
  if (!payment) return null;
  const { childPayments, ...root } = payment;
  return {
    id: root.id,
    appointmentId: root.appointmentId,
    payments: [root, ...childPayments],
    cap: TRACE_PAYMENT_CAP + 1,
    parkedGatewayPaymentId: null,
  };
}

/** A parked capture opened by its gateway payment id: its order's payment when it named one, else the capture alone. */
async function readParkedCaptureRoot(
  gatewayPaymentId: string,
): Promise<RootPayments | null> {
  if (!gatewayPaymentId.startsWith("pay_")) return null;
  const parked = await prisma.parkedCapture.findUnique({
    where: { gatewayPaymentId },
    select: { paymentId: true },
  });
  if (!parked) return null;
  const order = parked.paymentId
    ? await readPaymentRoot({ id: parked.paymentId })
    : null;
  return {
    id: gatewayPaymentId,
    appointmentId: order?.appointmentId ?? null,
    payments: order?.payments ?? [],
    cap: order?.cap ?? TRACE_PAYMENT_CAP + 1,
    parkedGatewayPaymentId: gatewayPaymentId,
  };
}

/** The payments a trace starts from: a payment by its own id or its gateway order id, a parked capture by its gateway payment id. */
async function readRootPayments(
  kind: EntityTrace["kind"],
  id: string,
): Promise<RootPayments | null> {
  if (kind === "payment") {
    if (isId(id)) return readPaymentRoot({ id });
    const gatewayId = normaliseLookupQuery(id);
    if (gatewayId.startsWith("order_")) {
      return readPaymentRoot({ paymentIntent: gatewayId });
    }
    return readParkedCaptureRoot(gatewayId);
  }
  if (!isId(id)) return null;
  const appointment = await prisma.appointment.findUnique({
    where: { id },
    select: {
      id: true,
      payments: {
        select: PAYMENT_SELECT,
        orderBy: { createdAt: "desc" },
        take: TRACE_PAYMENT_CAP + 1,
      },
    },
    relationLoadStrategy: "join",
  });
  if (!appointment) return null;
  return {
    id: appointment.id,
    appointmentId: appointment.id,
    payments: appointment.payments,
    cap: TRACE_PAYMENT_CAP,
    parkedGatewayPaymentId: null,
  };
}

function paymentRows(p: RootPayment): TraceRow[] {
  const money = { amountPaise: p.amountPaise, currency: SETTLEMENT_CURRENCY };
  return [
    ...makeRow("payment", p.id, "created", p.createdAt, {
      status: "Created",
      ...money,
      actor: p.user.name,
      detail: join([
        paymentGatewayLabel(p),
        `order ${p.paymentIntent}`,
        p.parentPaymentId && `side charge of ${p.parentPaymentId}`,
      ]),
    }),
    ...makeRow("payment", p.id, "captured", p.capturedAt, {
      status: "Captured",
      ...money,
      detail: p.gatewayPaymentId,
    }),
    ...makeRow("payment", p.id, "refund-owed", p.refundOwedAt, {
      status: "Refund owed",
      amountPaise: p.refundOwedPaise,
      currency: SETTLEMENT_CURRENCY,
      detail: p.refundOwedReason,
    }),
    ...makeRow("payment", p.id, "reconciled", p.lastReconciledAt, {
      status: "Reconciled with gateway",
    }),
    ...makeRow("payment", p.id, "deleted", p.deletedAt, { status: "Deleted" }),
    ...makeRow("payment", p.id, "status", p.updatedAt, {
      status: `Now ${enumWords(p.paymentStatus)}`,
      detail: "Last write to the payment row",
    }),
  ];
}

export interface TraceViewer {
  userId: string;
  role: string;
  /** System events are an admin surface; staff traces leave them out. */
  seesSystemEvents: boolean;
}

export async function readEntityTrace(args: {
  kind: EntityTrace["kind"];
  id: string;
  viewer: TraceViewer;
}): Promise<EntityTrace | null> {
  const root = await readRootPayments(args.kind, args.id);
  if (!root) return null;
  const t = new TraceCollector();
  const payments = t.addCapped("payment", root.payments, root.cap, (kept) =>
    kept.flatMap(paymentRows),
  );
  const P = payments.map((p) => p.id);
  const A = root.appointmentId;
  const take = TRACE_ROW_CAP + 1;
  const hasPayments = P.length > 0;

  if (hasPayments) {
    await t.read(
      "leg",
      TRACE_ROW_CAP,
      () =>
        prisma.paymentLeg.findMany({
          where: { paymentId: { in: P } },
          orderBy: { createdAt: "desc" },
          take,
          select: {
            id: true,
            source: true,
            amountPaise: true,
            sourceRef: true,
            createdAt: true,
          },
        }),
      (l) =>
        makeRow("leg", l.id, "created", l.createdAt, {
          status: `Funding leg: ${enumWords(l.source)}`,
          amountPaise: l.amountPaise,
          currency: "INR",
          detail: l.sourceRef,
        }),
    );
  }

  const refunds = hasPayments
    ? await t.read(
        "refund",
        TRACE_ROW_CAP,
        () =>
          prisma.refund.findMany({
            where: { paymentId: { in: P } },
            orderBy: { createdAt: "desc" },
            take,
            select: {
              id: true,
              amountPaise: true,
              status: true,
              reason: true,
              refundId: true,
              failureReason: true,
              failedAt: true,
              cascadedAt: true,
              deletedAt: true,
              createdAt: true,
              updatedAt: true,
            },
          }),
        (r) => {
          const money = {
            amountPaise: r.amountPaise,
            currency: SETTLEMENT_CURRENCY,
          };
          return [
            ...makeRow("refund", r.id, "created", r.createdAt, {
              status: "Refund created",
              ...money,
              detail: join([
                `gateway ${r.refundId}`,
                refundReasonText(r.reason),
              ]),
            }),
            ...makeRow("refund", r.id, "failed", r.failedAt, {
              status: "Refund failed",
              ...money,
              detail: r.failureReason,
            }),
            ...makeRow("refund", r.id, "cascaded", r.cascadedAt, {
              status: "Refund cascade applied",
              detail: "Earnings and documents adjusted",
            }),
            ...makeRow("refund", r.id, "deleted", r.deletedAt, {
              status: "Refund deleted",
            }),
            ...makeRow("refund", r.id, "status", r.updatedAt, {
              status: `Refund now ${enumWords(r.status)}`,
              ...money,
            }),
          ];
        },
      )
    : [];

  // A capture parked on one of these orders, or the one the trace was opened by, with its refunds to source.
  const parkedWhere: Prisma.ParkedCaptureWhereInput[] = [
    ...(hasPayments ? [{ paymentId: { in: P } }] : []),
    ...(root.parkedGatewayPaymentId
      ? [{ gatewayPaymentId: root.parkedGatewayPaymentId }]
      : []),
  ];
  const parkedCaptures =
    parkedWhere.length > 0
      ? await t.read(
          "refund",
          TRACE_ROW_CAP,
          () =>
            prisma.parkedCapture.findMany({
              where: { OR: parkedWhere },
              orderBy: { createdAt: "desc" },
              take,
              select: {
                id: true,
                gatewayPaymentId: true,
                currency: true,
                amountMinor: true,
                status: true,
                closedAt: true,
                createdAt: true,
                refunds: {
                  orderBy: { createdAt: "asc" },
                  take: TRACE_ROW_CAP + 1,
                  select: {
                    id: true,
                    gatewayRefundId: true,
                    amountMinor: true,
                    status: true,
                    opsActionId: true,
                    createdAt: true,
                    updatedAt: true,
                  },
                },
              },
            }),
          (c) => [
            ...makeRow("refund", c.id, "parked", c.createdAt, {
              status: "Capture parked: no booking or invoice can take it",
              amountPaise: c.amountMinor,
              // The one stored currency: a parked capture keeps the code the gateway sent.
              currency: c.currency,
              detail: `gateway ${c.gatewayPaymentId}`,
            }),
            ...c.refunds.slice(0, TRACE_ROW_CAP).flatMap((r) =>
              makeRow("refund", r.id, "status", r.updatedAt, {
                status: `Refund to source ${enumWords(r.status)}`,
                amountPaise: r.amountMinor,
                currency: c.currency,
                detail: join([
                  `gateway ${r.gatewayRefundId}`,
                  r.opsActionId
                    ? `console action ${r.opsActionId}`
                    : "made at the gateway",
                ]),
              }),
            ),
            ...makeRow("refund", c.id, "closed", c.closedAt, {
              status: "Parked capture refunded in full",
            }),
          ],
        )
      : [];
  // A capture with more refunds than the trace keeps reports the cut, as every capped source does.
  if (parkedCaptures.some((c) => c.refunds.length > TRACE_ROW_CAP)) {
    t.add("refund", [], true);
  }
  const parkedPaymentIds = parkedCaptures.map((c) => c.gatewayPaymentId);

  const disputes = hasPayments
    ? await t.read(
        "dispute",
        TRACE_ROW_CAP,
        () =>
          prisma.dispute.findMany({
            where: { paymentId: { in: P } },
            orderBy: { createdAt: "desc" },
            take,
            select: {
              id: true,
              amountPaise: true,
              status: true,
              reason: true,
              disputeId: true,
              dueAt: true,
              evidenceSubmittedAt: true,
              createdAt: true,
              updatedAt: true,
            },
          }),
        (d) => {
          const money = {
            amountPaise: d.amountPaise,
            currency: SETTLEMENT_CURRENCY,
          };
          return [
            ...makeRow("dispute", d.id, "opened", d.createdAt, {
              status: "Dispute opened",
              ...money,
              detail: join([
                d.reason,
                `gateway ${d.disputeId}`,
                d.dueAt &&
                  `respond by ${formatOperatorInstant(d.dueAt, "date")}`,
              ]),
            }),
            ...makeRow("dispute", d.id, "evidence", d.evidenceSubmittedAt, {
              status: "Evidence submitted",
            }),
            ...makeRow("dispute", d.id, "status", d.updatedAt, {
              status: `Dispute now ${enumWords(d.status)}`,
              ...money,
            }),
          ];
        },
      )
    : [];

  if (hasPayments) {
    await t.read(
      "ledger",
      TRACE_ROW_CAP,
      () =>
        prisma.ledgerTransaction.findMany({
          where: { paymentId: { in: P } },
          orderBy: { postedAt: "desc" },
          take,
          select: {
            id: true,
            kind: true,
            description: true,
            postedAt: true,
            entries: {
              select: {
                direction: true,
                amountPaise: true,
                account: { select: { kind: true } },
              },
            },
          },
          relationLoadStrategy: "join",
        }),
      (txn) => {
        const debits = txn.entries.filter((e) => e.direction === "DEBIT");
        const credits = txn.entries.filter((e) => e.direction === "CREDIT");
        const kinds = (list: typeof txn.entries) =>
          [
            ...new Set(list.map((e) => ledgerAccountLabel(e.account.kind))),
          ].join(", ");
        return makeRow("ledger", txn.id, "posted", txn.postedAt, {
          status: `Ledger: ${enumWords(txn.kind)}`,
          amountPaise: debits.reduce((s, e) => s + Number(e.amountPaise), 0),
          currency: "INR",
          detail: join([
            `${txn.entries.length} entries`,
            debits.length > 0 && `Debit ${kinds(debits)}`,
            credits.length > 0 && `Credit ${kinds(credits)}`,
            txn.description,
          ]),
        });
      },
    );
  }

  const holdRows = (
    holds: {
      id: string;
      reason: string;
      sourceRef: string;
      placedAt: Date;
      releasedAt: Date | null;
      note: string | null;
    }[],
  ) =>
    holds.flatMap((h) => [
      ...makeRow("hold", h.id, "placed", h.placedAt, {
        status: `Hold placed (${enumWords(h.reason)})`,
        detail: join([h.sourceRef, h.note]),
      }),
      ...makeRow("hold", h.id, "released", h.releasedAt, {
        status: "Hold released",
      }),
    ]);
  const HOLD_SELECT = {
    select: {
      id: true,
      reason: true,
      sourceRef: true,
      placedAt: true,
      releasedAt: true,
      note: true,
    },
    orderBy: { placedAt: "desc" },
    take: TRACE_ROW_CAP + 1,
  } as const;

  const earnings = hasPayments
    ? await t.read(
        "earnings",
        TRACE_ROW_CAP,
        () =>
          prisma.expertEarnings.findMany({
            where: { paymentId: { in: P } },
            orderBy: { createdAt: "desc" },
            take,
            select: {
              id: true,
              payoutId: true,
              releasedFromPayoutId: true,
              role: true,
              status: true,
              expertSharePaise: true,
              platformFeePaise: true,
              refundedSharePaise: true,
              holdUntilAt: true,
              paidAt: true,
              createdAt: true,
              updatedAt: true,
              expertProfile: {
                select: { user: { select: { name: true } } },
              },
              holds: HOLD_SELECT,
            },
            relationLoadStrategy: "join",
          }),
        (e) => {
          const money = {
            amountPaise: e.expertSharePaise,
            currency: SETTLEMENT_CURRENCY,
          };
          t.addCapped("hold", e.holds, TRACE_ROW_CAP, holdRows);
          return [
            ...makeRow("earnings", e.id, "created", e.createdAt, {
              status: "Earnings recorded",
              ...money,
              detail: join([
                `${shareOf(e.role)} share for ${e.expertProfile.user.name}`,
                `platform fee ${formatCurrencyAmount(Number(e.platformFeePaise), SETTLEMENT_CURRENCY)}`,
              ]),
            }),
            ...makeRow("earnings", e.id, "paid", e.paidAt, {
              status: "Earnings paid",
              ...money,
              detail: e.payoutId && `payout ${e.payoutId}`,
            }),
            ...makeRow("earnings", e.id, "status", e.updatedAt, {
              status: `Earnings now ${enumWords(e.status)}`,
              ...money,
              detail: join([
                e.holdUntilAt &&
                  `held until ${formatOperatorInstant(e.holdUntilAt, "date")}`,
                Number(e.refundedSharePaise) > 0 &&
                  `refunded share ${formatCurrencyAmount(Number(e.refundedSharePaise), SETTLEMENT_CURRENCY)}`,
              ]),
            }),
          ];
        },
      )
    : [];

  const orgTagged = payments.some(
    (p) => p.hostOrganizationId || p.organizationId,
  );
  const orgEarnings = orgTagged
    ? await t.read(
        "earnings",
        TRACE_ROW_CAP,
        () =>
          prisma.organizationEarnings.findMany({
            where: { paymentId: { in: P } },
            orderBy: { createdAt: "desc" },
            take,
            select: {
              id: true,
              orgPayoutId: true,
              role: true,
              status: true,
              orgSharePaise: true,
              createdAt: true,
              updatedAt: true,
              organization: { select: { name: true } },
              holds: HOLD_SELECT,
            },
            relationLoadStrategy: "join",
          }),
        (e) => {
          const money = {
            amountPaise: e.orgSharePaise,
            currency: SETTLEMENT_CURRENCY,
          };
          t.addCapped("hold", e.holds, TRACE_ROW_CAP, holdRows);
          return [
            ...makeRow("earnings", e.id, "created", e.createdAt, {
              status: "Organisation earnings recorded",
              ...money,
              detail: `${shareOf(e.role)} share for ${e.organization.name}`,
            }),
            ...makeRow("earnings", e.id, "status", e.updatedAt, {
              status: `Organisation earnings now ${enumWords(e.status)}`,
              ...money,
            }),
          ];
        },
      )
    : [];

  const payoutIds = [
    ...new Set(
      earnings.flatMap((e) =>
        [e.payoutId, e.releasedFromPayoutId].filter(
          (id): id is string => id !== null,
        ),
      ),
    ),
  ];
  if (payoutIds.length > 0) {
    await t.read(
      "payout",
      TRACE_ROW_CAP,
      () =>
        prisma.expertPayout.findMany({
          where: { id: { in: payoutIds } },
          orderBy: { createdAt: "desc" },
          take,
          select: {
            id: true,
            amountPaise: true,
            netAmountPaise: true,
            status: true,
            isInstant: true,
            failureReason: true,
            gatewayUtr: true,
            clawbackAmountPaise: true,
            clawbackInitiatedAt: true,
            approvedAt: true,
            processedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        }),
      (p) => {
        const money = {
          amountPaise: p.netAmountPaise ?? p.amountPaise,
          currency: SETTLEMENT_CURRENCY,
        };
        return [
          ...makeRow("payout", p.id, "created", p.createdAt, {
            status: "Payout created",
            ...money,
            detail: join([
              p.isInstant ? "instant payout" : "weekly batch",
              "covers this booking's earnings among others",
            ]),
          }),
          ...makeRow("payout", p.id, "approved", p.approvedAt, {
            status: "Payout approved",
          }),
          ...makeRow("payout", p.id, "processed", p.processedAt, {
            status: "Payout processed",
            ...money,
            detail: p.gatewayUtr && `UTR ${p.gatewayUtr}`,
          }),
          ...makeRow("payout", p.id, "clawback", p.clawbackInitiatedAt, {
            status: "Payout clawback",
            amountPaise: p.clawbackAmountPaise,
            currency: SETTLEMENT_CURRENCY,
          }),
          ...makeRow("payout", p.id, "status", p.updatedAt, {
            status: `Payout now ${enumWords(p.status)}`,
            ...money,
            detail: p.failureReason,
          }),
        ];
      },
    );
  }

  const orgPayoutIds = [
    ...new Set(
      orgEarnings
        .map((e) => e.orgPayoutId)
        .filter((id): id is string => id !== null),
    ),
  ];
  if (orgPayoutIds.length > 0) {
    await t.read(
      "payout",
      TRACE_ROW_CAP,
      () =>
        prisma.organizationPayout.findMany({
          where: { id: { in: orgPayoutIds } },
          orderBy: { createdAt: "desc" },
          take,
          select: {
            id: true,
            netPayoutPaise: true,
            status: true,
            failureReason: true,
            gatewayUtr: true,
            approvedAt: true,
            processedAt: true,
            failedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        }),
      (p) => {
        const money = {
          amountPaise: p.netPayoutPaise,
          currency: SETTLEMENT_CURRENCY,
        };
        return [
          ...makeRow("payout", p.id, "created", p.createdAt, {
            status: "Organisation payout created",
            ...money,
          }),
          ...makeRow("payout", p.id, "approved", p.approvedAt, {
            status: "Organisation payout approved",
          }),
          ...makeRow("payout", p.id, "processed", p.processedAt, {
            status: "Organisation payout processed",
            ...money,
            detail: p.gatewayUtr && `UTR ${p.gatewayUtr}`,
          }),
          ...makeRow("payout", p.id, "failed", p.failedAt, {
            status: "Organisation payout failed",
            detail: p.failureReason,
          }),
          ...makeRow("payout", p.id, "status", p.updatedAt, {
            status: `Organisation payout now ${enumWords(p.status)}`,
            ...money,
          }),
        ];
      },
    );
  }

  if (hasPayments) {
    await t.read(
      "invoice",
      TRACE_ROW_CAP,
      () =>
        prisma.consumerInvoice.findMany({
          where: { paymentId: { in: P } },
          orderBy: { issuedAt: "desc" },
          take,
          select: {
            id: true,
            invoiceNumber: true,
            totalPaise: true,
            issuedAt: true,
            creditNotes: {
              select: {
                id: true,
                creditNoteNumber: true,
                totalPaise: true,
                reason: true,
                refundId: true,
                issuedAt: true,
              },
              orderBy: { issuedAt: "desc" },
              take: TRACE_ROW_CAP + 1,
            },
          },
          relationLoadStrategy: "join",
        }),
      (inv) => {
        t.addCapped("creditNote", inv.creditNotes, TRACE_ROW_CAP, (kept) =>
          kept.flatMap((cn) =>
            makeRow("creditNote", cn.id, "issued", cn.issuedAt, {
              status: `Credit note ${cn.creditNoteNumber}`,
              amountPaise: cn.totalPaise,
              currency: SETTLEMENT_CURRENCY,
              detail: join([cn.reason, cn.refundId && `refund ${cn.refundId}`]),
            }),
          ),
        );
        return makeRow("invoice", inv.id, "issued", inv.issuedAt, {
          status: `Invoice ${inv.invoiceNumber}`,
          amountPaise: inv.totalPaise,
          currency: SETTLEMENT_CURRENCY,
        });
      },
    );
  }

  const billedOn = [
    ...new Set(
      payments
        .map((p) => p.billableToOrgInvoiceId)
        .filter((id): id is string => id !== null),
    ),
  ];
  if (billedOn.length > 0) {
    const credited = await readCreditedSettlements(prisma, billedOn);
    await t.read(
      "invoice",
      TRACE_ROW_CAP,
      () =>
        prisma.organizationInvoice.findMany({
          where: { id: { in: billedOn } },
          orderBy: { createdAt: "desc" },
          take,
          select: {
            id: true,
            invoiceNumber: true,
            status: true,
            totalPaise: true,
            issuedAt: true,
            paidAt: true,
            createdAt: true,
          },
        }),
      (inv) => {
        const money = {
          amountPaise: inv.totalPaise,
          currency: SETTLEMENT_CURRENCY,
        };
        const byCreditNote = credited.get(inv.id)?.byCreditNote ?? false;
        return [
          ...makeRow(
            "invoice",
            inv.id,
            "issued",
            inv.issuedAt ?? inv.createdAt,
            {
              status: `Organisation invoice ${invoiceNumberText(inv.invoiceNumber)} (now ${byCreditNote ? "settled by credit note" : enumWords(inv.status)})`,
              ...money,
              detail: "The payment was billed on this invoice",
            },
          ),
          ...makeRow("invoice", inv.id, "paid", inv.paidAt, {
            status: byCreditNote
              ? "Organisation invoice settled by credit note"
              : "Organisation invoice paid",
            ...money,
          }),
        ];
      },
    );
  }

  const refundIds = refunds.map((r) => r.id);
  const disputeIds = disputes.map((d) => d.id);
  if (orgTagged && (refundIds.length > 0 || disputeIds.length > 0)) {
    await t.read(
      "creditNote",
      TRACE_ROW_CAP,
      () =>
        prisma.creditNote.findMany({
          where: {
            OR: [
              { refundId: { in: refundIds } },
              { disputeId: { in: disputeIds } },
            ],
          },
          orderBy: { createdAt: "desc" },
          take,
          select: {
            id: true,
            creditNoteNumber: true,
            status: true,
            totalPaise: true,
            reason: true,
            issuedAt: true,
            createdAt: true,
          },
        }),
      (cn) =>
        makeRow("creditNote", cn.id, "issued", cn.issuedAt ?? cn.createdAt, {
          status: `Organisation credit note ${cn.creditNoteNumber} (now ${enumWords(cn.status)})`,
          amountPaise: cn.totalPaise,
          currency: "INR",
          detail: cn.reason,
        }),
    );
  }

  const occurrenceIds: string[] = [];
  if (A) {
    try {
      const timeline = await getBookingTimeline(A, { kind: "all" });
      const entries = timeline?.entries ?? [];
      const kept = entries.slice(0, TRACE_ROW_CAP);
      // From the booking's sessions, not the entries: a hidden row must not hide a session's audit.
      occurrenceIds.push(...(timeline?.occurrenceIds ?? []));
      t.add(
        "booking",
        kept.flatMap((entry) =>
          makeRow(
            "booking",
            entry.entityId,
            `${entry.kind}:${entry.id}`,
            new Date(entry.createdAt),
            {
              ...bookingTraceStep(entry),
              actor: entry.actor?.name ?? null,
            },
          ),
        ),
        entries.length > TRACE_ROW_CAP || Boolean(timeline?.truncated),
      );
    } catch (err) {
      t.fail("booking", err);
    }
  }

  const caseArms = [
    ...(A ? [{ appointmentId: A }] : []),
    ...(A
      ? [
          {
            subjects: {
              some: { subjectType: "APPOINTMENT" as const, subjectId: A },
            },
          },
        ]
      : []),
    ...(hasPayments
      ? [
          {
            subjects: {
              some: { subjectType: "PAYMENT" as const, subjectId: { in: P } },
            },
          },
          { recommendations: { some: { paymentId: { in: P } } } },
        ]
      : []),
  ];
  const cases =
    caseArms.length > 0
      ? await t.read(
          "support",
          CASE_CAP,
          () =>
            prisma.supportCase.findMany({
              where: { deletedAt: null, OR: caseArms },
              orderBy: { createdAt: "desc" },
              take: CASE_CAP + 1,
              select: {
                id: true,
                referenceNumber: true,
                title: true,
                createdAt: true,
                requester: { select: { name: true } },
                events: {
                  select: {
                    id: true,
                    kind: true,
                    fromValue: true,
                    toValue: true,
                    createdAt: true,
                    actor: { select: { name: true } },
                  },
                  orderBy: { createdAt: "desc" },
                  take: CASE_EVENT_CAP + 1,
                },
                recommendations: {
                  where: { paymentId: { in: P } },
                  select: {
                    id: true,
                    amountPaise: true,
                    isApproved: true,
                    createdAt: true,
                    decidedAt: true,
                    voidedAt: true,
                    proposedBy: { select: { name: true } },
                    decidedBy: { select: { name: true } },
                  },
                  take: TRACE_ROW_CAP + 1,
                },
              },
              relationLoadStrategy: "join",
            }),
          (c) => {
            t.addCapped("support", c.events, CASE_EVENT_CAP, (events) =>
              events.flatMap((ev) => {
                const shown = readableCaseEvent(ev);
                return makeRow(
                  "support",
                  c.id,
                  `event:${ev.id}`,
                  ev.createdAt,
                  {
                    status: `Case ${c.referenceNumber}: ${enumWords(ev.kind)}`,
                    actor: ev.actor?.name ?? null,
                    detail:
                      shown.summary ??
                      (shown.fromValue || shown.toValue
                        ? `${shown.fromValue ?? "—"} → ${shown.toValue ?? "—"}`
                        : null),
                  },
                );
              }),
            );
            t.addCapped("support", c.recommendations, TRACE_ROW_CAP, (recs) =>
              recs.flatMap((rec) => [
                ...makeRow("support", rec.id, "proposed", rec.createdAt, {
                  status: "Refund recommended",
                  amountPaise: rec.amountPaise,
                  currency: "INR",
                  actor: rec.proposedBy.name,
                  detail: `case ${c.referenceNumber}`,
                }),
                ...makeRow("support", rec.id, "decided", rec.decidedAt, {
                  status: rec.isApproved
                    ? "Recommendation approved"
                    : "Recommendation declined",
                  actor: rec.decidedBy?.name ?? null,
                }),
                ...makeRow("support", rec.id, "voided", rec.voidedAt, {
                  status: "Recommendation voided",
                }),
              ]),
            );
            return makeRow("support", c.id, "opened", c.createdAt, {
              status: `Case ${c.referenceNumber} opened`,
              actor: c.requester.name,
              detail: c.title,
            });
          },
        )
      : [];

  const caseIds = cases.map((c) => c.id);
  const recommendationIds = cases.flatMap((c) =>
    c.recommendations.slice(0, TRACE_ROW_CAP).map((r) => r.id),
  );
  const targets: { targetKind: string; ids: (string | null)[] }[] = [
    { targetKind: "Payment", ids: P },
    { targetKind: "Appointment", ids: [A] },
    { targetKind: "AppointmentOccurrence", ids: occurrenceIds },
    { targetKind: "Dispute", ids: disputeIds },
    { targetKind: "ExpertPayout", ids: payoutIds },
    { targetKind: "OrganizationPayout", ids: orgPayoutIds },
    { targetKind: "SupportCase", ids: caseIds },
    { targetKind: "SupportFinancialRecommendation", ids: recommendationIds },
    { targetKind: "ParkedCapture", ids: parkedPaymentIds },
  ];
  const opsArms = targets
    .map(({ targetKind, ids }) => ({
      targetKind,
      targetId: { in: ids.filter((id): id is string => Boolean(id)) },
    }))
    .filter((arm) => arm.targetId.in.length > 0);
  if (opsArms.length > 0) {
    // Staff read only their own audit rows, as on the Audit log.
    const ownOnly =
      args.viewer.role === "ADMIN" ? {} : { actorUserId: args.viewer.userId };
    await t.read(
      "opsAction",
      TRACE_ROW_CAP,
      () =>
        prisma.opsActionLog.findMany({
          where: { ...ownOnly, OR: opsArms },
          orderBy: { createdAt: "desc" },
          take,
          select: {
            id: true,
            action: true,
            targetKind: true,
            targetId: true,
            reason: true,
            actorRole: true,
            createdAt: true,
            actor: { select: { name: true } },
          },
          relationLoadStrategy: "join",
        }),
      (o) =>
        makeRow("opsAction", o.targetId, `ops:${o.id}`, o.createdAt, {
          status: `Console: ${o.action}`,
          actor: o.actor?.name ?? o.actorRole,
          detail: join([`${o.targetKind}`, o.reason]),
        }),
    );
  }

  if (args.viewer.seesSystemEvents) {
    const correlationIds = [
      ...P,
      ...P.map((id) => `partial-credit:${id}`),
      ...P.map((id) => `orphaned-payment:${id}`),
      ...payments.map((p) => p.paymentIntent),
      ...(A
        ? [
            `capture-cannot-seat:${A}`,
            `capture-unseated-seat:${A}`,
            `double-booking-blocked:${A}`,
          ]
        : []),
      ...caseIds.map((id) => `support-case:${id}`),
      ...parkedPaymentIds.map(unappliedCaptureKey),
    ];
    // An owed refund left to a person is filed under its payment and the key it was owed for.
    const owedRefundEvents = P.flatMap((id) =>
      [REFUND_NEEDS_SUPPORT_PREFIX, OWED_ALREADY_HELD_PREFIX].map((prefix) => ({
        correlationId: { startsWith: `${prefix}${id}:` },
      })),
    );
    if (correlationIds.length > 0) {
      await t.read(
        "systemEvent",
        TRACE_ROW_CAP,
        () =>
          prisma.systemEvent.findMany({
            where: {
              OR: [
                { correlationId: { in: correlationIds } },
                ...owedRefundEvents,
              ],
            },
            orderBy: { createdAt: "desc" },
            take,
            select: {
              id: true,
              category: true,
              severity: true,
              message: true,
              correlationId: true,
              createdAt: true,
            },
          }),
        (ev) =>
          makeRow(
            "systemEvent",
            ev.correlationId ?? ev.id,
            `event:${ev.id}`,
            ev.createdAt,
            {
              status: `${capitalise(enumWords(ev.category))} event (${enumWords(ev.severity)})`,
              detail: ev.message.slice(0, 200),
            },
          ),
      );
    }
  }

  const userId = payments[0]?.userId ?? null;
  return {
    kind: args.kind,
    id: root.id,
    paymentIds: P,
    buyerIds: [...new Set(payments.map((p) => p.userId))],
    appointmentId: A,
    userId,
    customer: payments[0]?.user ?? null,
    sentryHref: sentrySearchHref(root.id),
    rows: mergeTimeline(t.rows),
    sources: t.sourceReports(),
  };
}

/** A user id resolves to their recent payments and bookings, one statement. */
export async function readTraceCandidates(
  userId: string,
): Promise<TraceCandidates | null> {
  if (!isId(userId)) return null;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      payments: {
        orderBy: { createdAt: "desc" },
        take: TRACE_PAYMENT_CAP,
        select: {
          id: true,
          amountPaise: true,
          paymentStatus: true,
          createdAt: true,
        },
      },
      appointmentParticipations: {
        orderBy: { createdAt: "desc" },
        take: TRACE_PAYMENT_CAP,
        select: {
          role: true,
          appointment: {
            select: { id: true, appointmentType: true, createdAt: true },
          },
        },
      },
    },
    relationLoadStrategy: "join",
  });
  if (!user) return null;
  return {
    userId: user.id,
    name: user.name,
    payments: user.payments.map((p) => ({
      id: p.id,
      amountPaise: Number(p.amountPaise),
      currency: SETTLEMENT_CURRENCY,
      status: p.paymentStatus,
      createdAt: p.createdAt.toISOString(),
    })),
    appointments: user.appointmentParticipations.map((a) => ({
      id: a.appointment.id,
      type: a.appointment.appointmentType,
      role: a.role,
      createdAt: a.appointment.createdAt.toISOString(),
    })),
  };
}
