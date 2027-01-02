/**
 * #1771 K-1 — every back-office door writes exactly one OpsActionLog row: who,
 * as which role, on which surface, did what to which row, and why.
 *
 * Two shapes. A transactional door runs its handler and the row in ONE
 * transaction, so a rolled-back door leaves no row. A gateway door cannot sit
 * inside a transaction, so its row is written right after the call, carrying
 * `after.status` (SUCCEEDED or FAILED with the refusal code) either way. A
 * gateway door that records its intent writes the row REQUESTED before it acts
 * and settles that same row afterwards.
 */

import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server.js";
import { z } from "zod";

import prisma, { type Tx } from "@/lib/prisma";
import type { Session } from "@/lib/auth";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { requireFreshSession } from "@/lib/auth/step-up";
import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";
import { reportSentryError } from "@/lib/observability/report";
import { scheduleAfter } from "@/lib/api/after-safe";
import { isInvalidUuidInput } from "@/lib/db/pg-errors";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { withEventSeatLock } from "@/lib/booking/event-seat-lock";
import { CSV_EXPORT_ROW_CAP } from "./csv-export";
import { refusalResponse } from "./ops-refusal";
import { OpsRefusal, refusalCode } from "./ops-refusal-error";
import {
  NO_REASON_GIVEN,
  opsReasonSchema,
  opsReasonWithoutEmailSchema,
} from "./ops-reason";
import { newId } from "@/lib/ids/new-id";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export interface OpsActionInput {
  id?: string;
  actorUserId: string | null;
  actorRole: string;
  surface: BackofficeSurface;
  action: string;
  targetKind: string;
  targetId: string;
  reason: string;
  before?: Prisma.InputJsonValue;
  after?: Prisma.InputJsonValue;
  correlationId?: string | null;
}

/** Writes the one audit row, on the caller's transaction when it has one. */
export async function recordOpsAction(
  db: Pick<Tx, "opsActionLog">,
  input: OpsActionInput,
): Promise<{ id: string }> {
  return db.opsActionLog.create({
    data: {
      id: input.id,
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      surface: input.surface,
      action: input.action,
      targetKind: input.targetKind,
      targetId: input.targetId,
      reason: input.reason,
      before: input.before,
      after: input.after,
      correlationId: input.correlationId ?? null,
    },
    select: { id: true },
  });
}

export interface OpsActor {
  userId: string;
  role: string;
}

/** The audited actor of a gated request: its user and the role the session carries. */
export function opsActorOf(session: Session): OpsActor {
  return {
    userId: session.user.id,
    role: String(session.user.role ?? "UNKNOWN"),
  };
}

/** The back-office lists that export as CSV, and the record kind each export's audit row names. */
const CSV_EXPORT_TARGET_KIND = {
  payments: "PaymentsExport",
  refunds: "RefundsExport",
  disputes: "DisputesExport",
  payouts: "PayoutsExport",
  invoices: "InvoicesExport",
  tds: "TdsExport",
  auditLog: "AuditLogExport",
} as const;

export interface CsvExportAudit {
  actor: OpsActor;
  /** The surface the list's route is gated on. */
  surface: BackofficeSurface;
  list: keyof typeof CSV_EXPORT_TARGET_KIND;
  /** Statuses, tabs, dates and ids as given. A search term may be an email or a phone number: pass only whether one was applied. */
  filters: Prisma.InputJsonObject;
  /** Rows read for the file; it holds at most `CSV_EXPORT_ROW_CAP` of them. */
  rowsRead: number;
  /** For a list whose read is capped before its rows are counted: the file is incomplete. */
  truncated?: boolean;
}

/**
 * The one audit row a CSV export leaves. A route awaits it before it answers
 * the file, so an export that cannot be recorded sends none.
 */
export async function recordCsvExport(input: CsvExportAudit): Promise<void> {
  const pastRowCap = input.rowsRead > CSV_EXPORT_ROW_CAP;
  await recordOpsAction(prisma, {
    actorUserId: input.actor.userId,
    actorRole: input.actor.role,
    surface: input.surface,
    action: `${input.list}.export`,
    targetKind: CSV_EXPORT_TARGET_KIND[input.list],
    targetId: "csv",
    reason: "CSV export",
    after: {
      filters: input.filters,
      rows: pastRowCap ? CSV_EXPORT_ROW_CAP : input.rowsRead,
      truncated: pastRowCap || input.truncated === true,
    },
  });
}

export interface OpsDoorContext<B> {
  body: B & { reason: string };
  actor: OpsActor;
  params: Record<string, string>;
  /** The audit row's id, known up front so a refund can key on `ops:<id>`. */
  opsActionId: string;
  /** What the door's `price` cleared before the run; absent on a door without one. */
  priced?: PricedRequest;
}

/** Gives a tx door a cleanup that runs only when its transaction, the audit row included, does not commit. */
export type OnRollback = (cleanup: () => Promise<void>) => void;

/** What a request moves, priced before the run; a replay of a request already carried out moves nothing. */
export type PricedRequest = { amountPaise: number; replay: boolean };

export interface OpsDoorResult {
  target: { kind: string; id: string };
  response: Record<string, unknown>;
  before?: Prisma.InputJsonValue;
  after?: Prisma.InputJsonValue;
  correlationId?: string;
  status?: number;
  /**
   * Side effects that must not run if the transaction rolls back (e.g. a
   * failed audit-row write). Scheduled only once the commit resolved.
   */
  afterCommit?: () => unknown;
}

type TxDoor<B> = {
  mode: "tx";
  run: (
    tx: Tx,
    ctx: OpsDoorContext<B>,
    onRollback: OnRollback,
  ) => Promise<OpsDoorResult>;
};
/** Writes the door's row as REQUESTED with `detail`; a door calls it before an irreversible step, which a failed write stops. A second call replaces the detail. */
export type RecordOpsIntent = (detail: Prisma.InputJsonObject) => Promise<void>;

type GatewayDoor<B> = {
  mode: "gateway";
  /** Named before the call so a failed call is still logged against its row. */
  target: (ctx: OpsDoorContext<B>) => { kind: string; id: string };
  run: (
    ctx: OpsDoorContext<B>,
    recordIntent: RecordOpsIntent,
  ) => Promise<OpsDoorResult>;
};

// Next's route validator passes { params: Promise<ParamMap[route]> }; a
// Promise<unknown> accepts every route's params, read below as strings.
type RouteContext = { params: Promise<unknown> };

type OpsRouteHandler = (
  req: NextRequest,
  route: RouteContext,
) => Promise<NextResponse>;

interface OpsActionOptions<B> {
  /**
   * IAM and money doors also need a session re-authenticated within 15 minutes. A door only some of whose
   * bodies need it decides from the parsed body, still before the precheck and any audit row.
   */
  stepUp?: boolean | ((ctx: { body: B; actor: OpsActor }) => boolean);
  /**
   * Prices the request after the precheck, before any audit row; the run reads it as
   * `ctx.priced` and sends no more. A refusal it throws is the answer.
   */
  price?: (
    body: B & { reason: string },
    ctx: OpsDoorContext<B>,
  ) => number | PricedRequest | Promise<number | PricedRequest>;
  /** Refuses a body naming a key the door does not take; otherwise the key is dropped. */
  strictBody?: boolean;
  /** A tx door whose reads decide its write runs Serializable, retried on a conflict. */
  serializable?: boolean;
  /** A tx door on an event's seats runs under that appointment's seat lock, as removals do. */
  eventSeatLock?: (params: Record<string, string>) => string;
  /** Runs after the body parses, before any audit row or transaction; a refusal it throws is the answer. */
  precheck?: (ctx: {
    body: B & { reason: string };
    actor: OpsActor;
    params: Record<string, string>;
  }) => Promise<void>;
  /** Whether this body must carry a reason; a body that need not, and sends none, is logged with NO_REASON_GIVEN. Absent: every body must. */
  reasonRequired?: (body: B) => boolean;
  /** Refuses a reason that holds an email address. */
  reasonWithoutEmail?: boolean;
}

const SERIALIZABLE_TX = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  maxWait: 10_000,
  timeout: 15_000,
} as const;

type Body<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;
type Door<B> = TxDoor<B> | GatewayDoor<B>;

/**
 * The route shell every console door shares: the surface gate, a Zod body
 * with a required `reason`, the handler, the audit row, and typed refusals.
 * The acting operator's call is final; no door waits for a second operator.
 */
export function withOpsAction<S extends z.ZodRawShape>(
  surface: BackofficeSurface,
  /** A fixed name, or one read off the body (approve vs reject). */
  actionOf: string | ((body: Body<S>) => string),
  shape: S,
  door: Door<Body<S>>,
  options: OpsActionOptions<Body<S>> = {},
): OpsRouteHandler {
  const base = z.object(shape).extend({
    reason: options.reasonWithoutEmail
      ? opsReasonWithoutEmailSchema
      : opsReasonSchema,
  });
  const schema = options.strictBody ? base.strict() : base;
  type Ctx = OpsDoorContext<Body<S>>;
  const actionFor = (body: Body<S>) =>
    typeof actionOf === "string" ? actionOf : actionOf(body);

  /** Adds NO_REASON_GIVEN to a body that sends no reason and need not; a reason that is sent is left for the schema to judge. */
  const withDefaultReason = (raw: unknown): unknown => {
    if (!options.reasonRequired || !isJsonObject(raw) || "reason" in raw) {
      return raw;
    }
    const body = z.object(shape).safeParse(raw);
    if (!body.success || options.reasonRequired(body.data)) return raw;
    return { ...raw, reason: NO_REASON_GIVEN };
  };

  /** Runs the door and writes its audit row. */
  const execute = async (ctx: Ctx, action: string): Promise<OpsDoorResult> => {
    const row = (r: OpsDoorResult, after?: Prisma.InputJsonValue) => ({
      id: ctx.opsActionId,
      actorUserId: ctx.actor.userId,
      actorRole: ctx.actor.role,
      surface,
      action,
      targetKind: r.target.kind,
      targetId: r.target.id,
      reason: ctx.body.reason,
      before: r.before,
      after: after ?? r.after,
      correlationId: r.correlationId,
    });
    let result: OpsDoorResult;
    if (door.mode === "tx") {
      const cleanups: (() => Promise<void>)[] = [];
      const work = async (tx: Tx) => {
        const r = await door.run(tx, ctx, (cleanup) => cleanups.push(cleanup));
        await recordOpsAction(tx, row(r));
        return r;
      };
      const commit = (renew: () => Promise<void>) =>
        options.serializable
          ? withSerializableRetry(async () => {
              await renew();
              return prisma.$transaction(work, SERIALIZABLE_TX);
            })
          : renew().then(() => prisma.$transaction(work));
      const lockId = options.eventSeatLock?.(ctx.params);
      result = await (
        lockId
          ? withEventSeatLock(lockId, commit)
          : commit(async () => undefined)
      ).catch(async (error: unknown) => {
        for (const cleanup of cleanups) await cleanup();
        throw error;
      });
    } else {
      result = await runGatewayDoor(door, ctx, row);
    }
    if (result.afterCommit) {
      void scheduleAfter(result.afterCommit, `ops:${action}`);
    }
    return result;
  };

  const failed = (err: unknown, action: string, opsActionId: string) => {
    const refused = refusalResponse(err);
    if (refused) return refused;
    reportSentryError(err, {
      subsystem: "admin",
      op: `ops:${action}`,
      extra: { opsActionId },
    });
    // The report above drops an id the caller mistyped and keeps one of our own.
    if (isInvalidUuidInput(err)) {
      return NextResponse.json(
        {
          error:
            "One of the ids in this request isn’t an id. Check it before you try again.",
          code: "INVALID_ID",
        },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { error: "Something went wrong — please try again.", code: "FAILED" },
      { status: 500 },
    );
  };

  const handler: OpsRouteHandler = async (req, route) => {
    const auth = await requireBackofficeSurface(surface, { expectUser: true });
    if (auth.error) return auth.error;
    if (options.stepUp === true) {
      const stale = requireFreshSession(auth.session);
      if (stale) return stale;
    }
    const parsed = schema.safeParse(
      withDefaultReason(await req.json().catch(() => ({}))),
    );
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: parsed.error.issues[0]?.message ?? "Invalid request",
          code: "INVALID_BODY",
        },
        { status: 400 },
      );
    }
    const ctx: Ctx = {
      body: parsed.data as Body<S> & { reason: string },
      actor: opsActorOf(auth.session),
      params:
        ((await route?.params) as Record<string, string> | undefined) ?? {},
      opsActionId: newId(),
    };
    if (typeof options.stepUp === "function" && options.stepUp(ctx)) {
      const stale = requireFreshSession(auth.session);
      if (stale) return stale;
    }
    const action = actionFor(ctx.body);
    try {
      await options.precheck?.(ctx);
      if (options.price) {
        const price = await options.price(ctx.body, ctx);
        ctx.priced =
          typeof price === "number"
            ? { amountPaise: price, replay: false }
            : price;
      }
      const result = await execute(ctx, action);
      return NextResponse.json(
        {
          ...withAmountCurrency(result.response),
          opsActionId: ctx.opsActionId,
        },
        { status: result.status ?? 200 },
      );
    } catch (err) {
      return failed(err, action, ctx.opsActionId);
    }
  };

  return handler;
}

async function runGatewayDoor<B>(
  door: GatewayDoor<B>,
  ctx: OpsDoorContext<B>,
  row: (r: OpsDoorResult, after?: Prisma.InputJsonValue) => OpsActionInput,
): Promise<OpsDoorResult> {
  const target = door.target(ctx);
  let intent: Prisma.InputJsonObject | null = null;
  // An intent row changes in place, only while it is still REQUESTED; with none, the one row is written now.
  const write = async (input: OpsActionInput) => {
    if (!intent) {
      await recordOpsAction(prisma, input);
      return;
    }
    const written = await prisma.opsActionLog.updateMany({
      where: { id: input.id, after: { path: ["status"], equals: "REQUESTED" } },
      data: {
        after: { ...intent, ...(isJsonObject(input.after) ? input.after : {}) },
      },
    });
    if (written.count !== 1) {
      throw new Error(`ops action ${input.id} has no REQUESTED row to settle`);
    }
  };
  const recordIntent: RecordOpsIntent = async (detail) => {
    await write(
      row({ target, response: {} }, { status: "REQUESTED", ...detail }),
    );
    intent = detail;
  };
  let result: OpsDoorResult;
  try {
    result = await door.run(ctx, recordIntent);
  } catch (err) {
    // The call may have moved money before it threw; the row says it was tried.
    await write(
      row(
        { target, response: {} },
        {
          status: "FAILED",
          code: refusalCode(err),
          ...(err instanceof OpsRefusal ? err.auditAfter : undefined),
        },
      ),
    ).catch((logErr: unknown) =>
      reportSentryError(logErr, { subsystem: "admin", op: "ops-log" }),
    );
    throw err;
  }
  const after = {
    status: "SUCCEEDED",
    ...(isJsonObject(result.after) ? result.after : {}),
  };
  // The money already moved; a lost audit row pages rather than failing the answer.
  await write(row(result, after)).catch((logErr: unknown) =>
    reportSentryError(logErr, { subsystem: "admin", op: "ops-log" }),
  );
  return result;
}

function isJsonObject(v: unknown): v is Prisma.InputJsonObject {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
