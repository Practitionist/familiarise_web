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
import {
  hasBackofficePermission,
  type BackofficeSurface,
} from "@/lib/auth/backoffice-permissions";
import { reportSentryError } from "@/lib/observability/report";
import { scheduleAfter } from "@/lib/api/after-safe";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { withEventSeatLock } from "@/lib/booking/event-seat-lock";
import { UserRoleEnum } from "@/schemas/user";
import { CSV_EXPORT_ROW_CAP } from "./csv-export";
import { OpsRefusal, refusalCode, refusalResponse } from "./ops-refusal";
import { opsReasonSchema } from "./ops-reason";
import {
  markProposalExecuted,
  openProposal,
  requiresSecondApprover,
} from "./ops-proposals";
import { newId } from "@/lib/ids/new-id";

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
  /** What the second-approver check cleared: the price of a request run unheld, or the amount a second admin approved; absent when unbounded. */
  priced?: PricedRequest;
}

/** A door's second-approver price; a replay of a request already carried out moves nothing. */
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
  run: (tx: Tx, ctx: OpsDoorContext<B>) => Promise<OpsDoorResult>;
};
/** Writes the door's row as REQUESTED with `detail`; a door calls it before an irreversible step, which a failed write stops. */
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

/** F10: a door whose amount can exceed the threshold names how to price and target it. */
export interface SecondApprover<B> {
  /** The door's route; the approve door dispatches a stored proposal on it. */
  route: string;
  target: (ctx: OpsDoorContext<B>) => { kind: string; id: string };
  /** What the door would move, in paise (Infinity when unbounded), or a priced replay. */
  amountPaise: (
    body: B & { reason: string },
    ctx: OpsDoorContext<B>,
  ) => number | PricedRequest | Promise<number | PricedRequest>;
}

interface OpsActionOptions<B> {
  /** IAM and money doors also need a session re-authenticated within 15 minutes. */
  stepUp?: boolean;
  secondApprover?: SecondApprover<B>;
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
  }) => Promise<void>;
  /** Old body key → current key, applied only to a stored proposal's body before its replay re-parses it. */
  renamedBodyKeys?: Readonly<Record<string, keyof B & string>>;
  /** Whether this body must carry a reason; a body that need not, and sends none, is logged with NO_REASON_GIVEN. Absent: every body must. */
  reasonRequired?: (body: B) => boolean;
}

/** The audit row's reason when a door did not require one and none was sent. */
export const NO_REASON_GIVEN = "No reason given";

const SERIALIZABLE_TX = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  maxWait: 10_000,
  timeout: 15_000,
} as const;

/** A proposal another ADMIN approved, replayed through its own door. */
export interface ApprovedProposal {
  id: string;
  action: string;
  requestBody: Prisma.JsonValue;
  routeParams: Prisma.JsonValue;
  proposedById: string | null;
  /** The amount the approver cleared, in paise; null when unbounded. */
  amountPaise: number | null;
}

export interface ProposableOpsDoor {
  proposalRoute: string;
  executeApproved: (input: {
    proposal: ApprovedProposal;
    actor: OpsActor;
  }) => Promise<{ opsActionId: string; response: Record<string, unknown> }>;
}

type Body<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;
type Door<B> = TxDoor<B> | GatewayDoor<B>;

const routeParamsSchema = z.record(z.string(), z.string());

/**
 * The route shell every console door shares: the surface gate, a Zod body
 * with a required `reason`, the handler, the audit row, and typed refusals.
 * With `secondApprover`, an amount above the threshold is held for another ADMIN.
 */
export function withOpsAction<S extends z.ZodRawShape>(
  surface: BackofficeSurface,
  actionOf: string | ((body: Body<S>) => string),
  shape: S,
  door: Door<Body<S>>,
  options: OpsActionOptions<Body<S>> & {
    secondApprover: SecondApprover<Body<S>>;
  },
): OpsRouteHandler & ProposableOpsDoor;
export function withOpsAction<S extends z.ZodRawShape>(
  surface: BackofficeSurface,
  /** A fixed name, or one read off the body (approve vs reject). */
  actionOf: string | ((body: Body<S>) => string),
  shape: S,
  door: Door<Body<S>>,
  options?: OpsActionOptions<Body<S>>,
): OpsRouteHandler;
export function withOpsAction<S extends z.ZodRawShape>(
  surface: BackofficeSurface,
  actionOf: string | ((body: Body<S>) => string),
  shape: S,
  door: Door<Body<S>>,
  options: OpsActionOptions<Body<S>> = {},
): OpsRouteHandler | (OpsRouteHandler & ProposableOpsDoor) {
  const base = z.object(shape).extend({ reason: opsReasonSchema });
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

  /** Runs the door and writes its audit row; a replayed proposal is linked and marked EXECUTED. */
  const execute = async (
    ctx: Ctx,
    action: string,
    proposal?: ApprovedProposal,
  ): Promise<OpsDoorResult> => {
    const link = proposal
      ? { proposalId: proposal.id, proposedById: proposal.proposedById }
      : null;
    const row = (r: OpsDoorResult, after?: Prisma.InputJsonValue) => {
      const base = after ?? r.after;
      return {
        id: ctx.opsActionId,
        actorUserId: ctx.actor.userId,
        actorRole: ctx.actor.role,
        surface,
        action,
        targetKind: r.target.kind,
        targetId: r.target.id,
        reason: ctx.body.reason,
        before: r.before,
        after: link ? { ...(isJsonObject(base) ? base : {}), ...link } : base,
        correlationId: r.correlationId,
      };
    };
    let result: OpsDoorResult;
    if (door.mode === "tx") {
      const work = async (tx: Tx) => {
        const r = await door.run(tx, ctx);
        await recordOpsAction(tx, row(r));
        if (
          proposal &&
          (await markProposalExecuted(tx, proposal.id, ctx.opsActionId)) !== 1
        ) {
          throw new OpsRefusal(
            "PROPOSAL_DECIDED",
            "This proposal is no longer approved.",
          );
        }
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
      result = lockId
        ? await withEventSeatLock(lockId, commit)
        : await commit(async () => undefined);
    } else {
      result = await runGatewayDoor(door, ctx, row);
      // The money already moved; a lost EXECUTED mark pages rather than failing the answer.
      if (proposal) {
        await markProposalExecuted(prisma, proposal.id, ctx.opsActionId).catch(
          (err: unknown) =>
            reportSentryError(err, { subsystem: "admin", op: "ops-proposal" }),
        );
      }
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
    return NextResponse.json(
      { error: "Something went wrong — please try again.", code: "FAILED" },
      { status: 500 },
    );
  };

  const handler: OpsRouteHandler = async (req, route) => {
    const auth = await requireBackofficeSurface(surface, { expectUser: true });
    if (auth.error) return auth.error;
    if (options.stepUp) {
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
    const action = actionFor(ctx.body);
    try {
      await options.precheck?.(ctx);
      if (options.secondApprover) {
        const held = await proposeIfRequired(
          options.secondApprover,
          surface,
          action,
          ctx,
        );
        if ("proposal" in held) {
          return NextResponse.json(
            {
              proposalId: held.proposal.id,
              status: "PROPOSED",
              expiresAt: held.proposal.expiresAt.toISOString(),
              opsActionId: ctx.opsActionId,
            },
            { status: 202 },
          );
        }
        ctx.priced = held.priced;
      }
      const result = await execute(ctx, action);
      return NextResponse.json(
        { ...result.response, opsActionId: ctx.opsActionId },
        { status: result.status ?? 200 },
      );
    } catch (err) {
      return failed(err, action, ctx.opsActionId);
    }
  };

  const secondApprover = options.secondApprover;
  if (!secondApprover) return handler;
  const executeApproved: ProposableOpsDoor["executeApproved"] = async ({
    proposal,
    actor,
  }) => {
    const role = UserRoleEnum.safeParse(actor.role);
    if (!role.success || !hasBackofficePermission(role.data, surface)) {
      throw new OpsRefusal(
        "FORBIDDEN",
        "You cannot run this action yourself, so you cannot approve it.",
        403,
      );
    }
    const body = schema.safeParse(
      withRenamedKeys(proposal.requestBody, options.renamedBodyKeys),
    );
    const params = routeParamsSchema.safeParse(proposal.routeParams);
    if (!body.success || !params.success) {
      throw new OpsRefusal(
        "PROPOSAL_INVALID",
        "This proposal's stored request no longer validates; propose it again.",
      );
    }
    const ctx: Ctx = {
      body: body.data as Body<S> & { reason: string },
      actor,
      params: params.data,
      opsActionId: newId(),
      // A replay prices at 0 and is never held, so an approved amount is never a replay.
      ...(proposal.amountPaise === null
        ? {}
        : { priced: { amountPaise: proposal.amountPaise, replay: false } }),
    };
    const action = actionFor(ctx.body);
    await options.precheck?.(ctx);
    if (action !== proposal.action) {
      throw new OpsRefusal(
        "PROPOSAL_INVALID",
        "This proposal's stored request names a different action.",
      );
    }
    const result = await execute(ctx, action, proposal);
    return { opsActionId: ctx.opsActionId, response: result.response };
  };
  return Object.assign(handler, {
    proposalRoute: secondApprover.route,
    executeApproved,
  });
}

/** Holds the door as a PROPOSED row when F10 needs a second ADMIN; otherwise answers how it was priced. */
async function proposeIfRequired<B>(
  secondApprover: SecondApprover<B>,
  surface: BackofficeSurface,
  action: string,
  ctx: OpsDoorContext<B>,
): Promise<
  { proposal: { id: string; expiresAt: Date } } | { priced: PricedRequest }
> {
  const price = await secondApprover.amountPaise(ctx.body, ctx);
  const priced =
    typeof price === "number" ? { amountPaise: price, replay: false } : price;
  const { amountPaise } = priced;
  if (!(await requiresSecondApprover(prisma, amountPaise))) return { priced };
  const target = secondApprover.target(ctx);
  // A JSON round-trip, not a clone: the row holds exactly what the replay re-parses.
  const requestBody: Prisma.InputJsonValue = JSON.parse(
    JSON.stringify(ctx.body),
  );
  try {
    const proposal = await prisma.$transaction(async (tx) => {
      const opened = await openProposal(tx, {
        action,
        route: secondApprover.route,
        target,
        amountPaise,
        requestBody,
        routeParams: ctx.params,
        proposedById: ctx.actor.userId,
        reason: ctx.body.reason,
        now: new Date(),
      });
      await recordOpsAction(tx, {
        id: ctx.opsActionId,
        actorUserId: ctx.actor.userId,
        actorRole: ctx.actor.role,
        surface,
        action: "ops-proposal.propose",
        targetKind: target.kind,
        targetId: target.id,
        reason: ctx.body.reason,
        after: {
          proposalId: opened.id,
          action,
          amountPaise: Number.isFinite(amountPaise) ? amountPaise : null,
        },
      });
      return opened;
    });
    return { proposal };
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new OpsRefusal(
        "PROPOSAL_PENDING",
        "This action is already waiting for a second admin's approval.",
      );
    }
    throw err;
  }
}

async function runGatewayDoor<B>(
  door: GatewayDoor<B>,
  ctx: OpsDoorContext<B>,
  row: (r: OpsDoorResult, after?: Prisma.InputJsonValue) => OpsActionInput,
): Promise<OpsDoorResult> {
  const target = door.target(ctx);
  let intent: Prisma.InputJsonObject | null = null;
  const recordIntent: RecordOpsIntent = async (detail) => {
    await recordOpsAction(
      prisma,
      row({ target, response: {} }, { status: "REQUESTED", ...detail }),
    );
    intent = detail;
  };
  // An intent row is settled in place, only while it is still REQUESTED; otherwise the one row is written now.
  const settle = async (input: OpsActionInput) => {
    if (!intent) {
      await recordOpsAction(prisma, input);
      return;
    }
    const settled = await prisma.opsActionLog.updateMany({
      where: { id: input.id, after: { path: ["status"], equals: "REQUESTED" } },
      data: {
        after: { ...intent, ...(isJsonObject(input.after) ? input.after : {}) },
      },
    });
    if (settled.count !== 1) {
      throw new Error(`ops action ${input.id} has no REQUESTED row to settle`);
    }
  };
  let result: OpsDoorResult;
  try {
    result = await door.run(ctx, recordIntent);
  } catch (err) {
    // The call may have moved money before it threw; the row says it was tried.
    await settle(
      row(
        { target, response: {} },
        { status: "FAILED", code: refusalCode(err) },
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
  await settle(row(result, after)).catch((logErr: unknown) =>
    reportSentryError(logErr, { subsystem: "admin", op: "ops-log" }),
  );
  return result;
}

/** Moves each old key's value (null included) to its current key unless the body already names it. */
function withRenamedKeys(
  stored: Prisma.JsonValue,
  renames: Readonly<Record<string, string>> | undefined,
): unknown {
  if (!renames || !isJsonObject(stored)) return stored;
  const body: Record<string, unknown> = { ...stored };
  for (const [oldKey, newKey] of Object.entries(renames)) {
    if (!(oldKey in body)) continue;
    if (!(newKey in body)) body[newKey] = body[oldKey];
    delete body[oldKey];
  }
  return body;
}

function isJsonObject(v: unknown): v is Prisma.InputJsonObject {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
