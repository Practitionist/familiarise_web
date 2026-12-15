/**
 * The one writer of the class session return ledger (`SessionReturn` and its entries): a class seat's session gets
 * back at most its unit, whichever door returns it, by the CHECK in migration 20261215100000. Every call runs in the
 * transaction that returns the money or credit, and takes the payment row's lock first, as the seat doors do.
 */
import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";

/** What a refund returns, declared by every caller of the refund rails. */
export type SessionReturnScope =
  /** One class session, by any occurrence that carries its number. */
  | { kind: "session"; occurrenceId: string }
  /** Sends money an owed marker or a seat release already recorded under the refund's key. */
  | { kind: "obligation" }
  /** No class session: a whole capture, a booking that is not a class, or an amount that names no session. */
  | { kind: "payment" };

/** What a write did: recorded (or found already recorded under its key), refused for want of room, or not a tracked class seat. */
export type SessionReturnOutcome = "recorded" | "refused" | "untracked";

/** The row of the seat's rounding residue: its price less one unit per session sold. */
export const RESIDUE_ORDINAL = 0;

/** The prefix of the one item a refund that went through after its session's room was taken leaves for a person. */
export const SESSION_RETURN_OVER_PREFIX = "session-return-over:";

const keyBase = (key: string) => key.split(":restored:")[0];

type SeatUnits = {
  paymentId: string;
  appointmentId: string;
  sold: readonly number[];
  unitPaise: number;
  residuePaise: number;
};

type LedgerRow = {
  id: string;
  ordinal: number;
  capPaise: number;
  returnedPaise: number;
};

/** Locks the payment row; every ledger write takes it before any session row, so racing doors queue in one order. */
export async function lockSessionReturnPaymentTx(
  tx: Tx,
  paymentId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentId} FOR UPDATE`;
}

/**
 * The seat a payment funds on a class, and its units from the payment as it stands: the price (a credit seat's
 * credit value) over the sessions sold, the remainder on the residue row. Null when the payment funds no class seat
 * that stores its sessions, which the ledger does not track.
 */
async function seatUnitsTx(
  tx: Tx,
  paymentId: string,
): Promise<SeatUnits | null> {
  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    relationLoadStrategy: "join",
    select: {
      userId: true,
      amountPaise: true,
      paymentIntent: true,
      appointmentId: true,
      appointment: { select: { classId: true } },
    },
  });
  if (!payment?.appointmentId || !payment.appointment?.classId) return null;
  const seat =
    (await tx.appointmentParticipant.findFirst({
      where: {
        appointmentId: payment.appointmentId,
        role: "LEARNER",
        paymentId,
      },
      select: { sessionsSold: true },
    })) ??
    (await tx.appointmentParticipant.findFirst({
      where: {
        appointmentId: payment.appointmentId,
        role: "LEARNER",
        paymentId: null,
        userId: payment.userId,
      },
      select: { sessionsSold: true },
    }));
  const sold = [...new Set(seat?.sessionsSold ?? [])];
  if (sold.length === 0) return null;
  let valuePaise = Number(payment.amountPaise);
  if (isFreeCreditIntent(payment.paymentIntent)) {
    const usages = await tx.referralCreditUsage.findMany({
      where: { paymentId },
      select: { originalAmountPaise: true },
    });
    valuePaise = usages.reduce((sum, u) => sum + u.originalAmountPaise, 0);
  }
  const unitPaise = Math.floor(valuePaise / sold.length);
  return {
    paymentId,
    appointmentId: payment.appointmentId,
    sold,
    unitPaise,
    residuePaise: valuePaise - unitPaise * sold.length,
  };
}

const unitOf = (units: SeatUnits, ordinal: number) =>
  ordinal === RESIDUE_ORDINAL ? units.residuePaise : units.unitPaise;

/**
 * Brings every row of the payment to its units now. A session that already got back more than a lowered unit keeps
 * what it got as its unit and cap; a closed one keeps its cap, never raised, and never below what it got back.
 */
async function rebaseTx(tx: Tx, units: SeatUnits): Promise<void> {
  const unit = units.unitPaise;
  const residue = units.residuePaise;
  await tx.$executeRaw`
    WITH target AS (
      SELECT id,
        CASE WHEN "ordinal" = 0 THEN ${residue}::bigint ELSE ${unit}::bigint END AS base,
        "returnedPaise", "capPaise", "closedAt"
      FROM "SessionReturn" WHERE "paymentId" = ${units.paymentId}::uuid
    ), next AS (
      SELECT id,
        GREATEST(base, "returnedPaise") AS unit,
        CASE WHEN "closedAt" IS NULL THEN GREATEST(base, "returnedPaise")
             ELSE GREATEST(LEAST("capPaise", base), "returnedPaise") END AS cap
      FROM target
    )
    UPDATE "SessionReturn" AS s
    SET "unitPaise" = n.unit, "capPaise" = n.cap, "updatedAt" = now()
    FROM next n
    WHERE s.id = n.id AND (s."unitPaise" <> n.unit OR s."capPaise" <> n.cap)`;
}

/** The payment's rows for these session numbers, created at their units when absent. */
async function rowsTx(
  tx: Tx,
  units: SeatUnits,
  ordinals: readonly number[],
): Promise<LedgerRow[]> {
  for (const ordinal of ordinals) {
    const unit = unitOf(units, ordinal);
    await tx.$executeRaw`
      INSERT INTO "SessionReturn" ("id", "paymentId", "appointmentId", "ordinal", "unitPaise", "capPaise", "updatedAt")
      VALUES (uuidv7(), ${units.paymentId}::uuid, ${units.appointmentId}::uuid, ${ordinal}, ${unit}::bigint, ${unit}::bigint, now())
      ON CONFLICT ("paymentId", "ordinal") DO NOTHING`;
  }
  const rows = await tx.$queryRaw<
    { id: string; ordinal: number; capPaise: bigint; returnedPaise: bigint }[]
  >`
    SELECT id, "ordinal", "capPaise", "returnedPaise" FROM "SessionReturn"
    WHERE "paymentId" = ${units.paymentId}::uuid AND "ordinal" = ANY(${[...ordinals]}::int[])
    ORDER BY "ordinal"`;
  return rows.map((r) => ({
    id: r.id,
    ordinal: r.ordinal,
    capPaise: Number(r.capPaise),
    returnedPaise: Number(r.returnedPaise),
  }));
}

/** Adds `paise` to one row within its cap, closing it at its new total when `close`; false when there is no room. */
async function addTx(
  tx: Tx,
  row: { id: string },
  paise: number,
  entry: {
    kind: "REFUND" | "OWED_MARKER" | "CREDIT_RETURN" | "SEAT_CLOSE" | "RETAKE";
    sourceKey: string;
    refundId: string | null;
  },
  close = false,
): Promise<boolean> {
  const moved = close
    ? await tx.$queryRaw<{ returnedPaise: bigint }[]>`
        UPDATE "SessionReturn"
        SET "returnedPaise" = "returnedPaise" + ${paise}::bigint,
            "capPaise" = "returnedPaise" + ${paise}::bigint,
            "closedAt" = COALESCE("closedAt", now()),
            "updatedAt" = now()
        WHERE id = ${row.id}::uuid AND "returnedPaise" + ${paise}::bigint <= "capPaise"
        RETURNING "returnedPaise"`
    : await tx.$queryRaw<{ returnedPaise: bigint }[]>`
        UPDATE "SessionReturn"
        SET "returnedPaise" = "returnedPaise" + ${paise}::bigint, "updatedAt" = now()
        WHERE id = ${row.id}::uuid AND "returnedPaise" + ${paise}::bigint <= "capPaise"
        RETURNING "returnedPaise"`;
  if (moved.length === 0) return false;
  if (paise === 0 && entry.kind !== "SEAT_CLOSE") return true;
  await appendTx(tx, row.id, paise, Number(moved[0].returnedPaise), entry);
  return true;
}

async function appendTx(
  tx: Tx,
  rowId: string,
  deltaPaise: number,
  returnedTotalPaise: number,
  entry: { kind: string; sourceKey: string; refundId: string | null },
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "SessionReturnEntry" ("id", "sessionReturnId", "kind", "deltaPaise", "returnedTotalPaise", "sourceKey", "refundId")
    VALUES (uuidv7(), ${rowId}::uuid, ${entry.kind}::"SessionReturnKind", ${deltaPaise}::bigint,
            ${returnedTotalPaise}::bigint, ${keyBase(entry.sourceKey)}, ${entry.refundId}::uuid)`;
}

/** What the entries under `sourceKey` still hold on one row: above zero, that obligation is recorded. */
async function heldUnderKeyTx(
  tx: Tx,
  rowId: string,
  sourceKey: string,
): Promise<number> {
  const [row] = await tx.$queryRaw<{ net: bigint | null }[]>`
    SELECT SUM("deltaPaise") AS net FROM "SessionReturnEntry"
    WHERE "sessionReturnId" = ${rowId}::uuid AND "sourceKey" = ${keyBase(sourceKey)}`;
  return Number(row?.net ?? 0);
}

/**
 * Records `paise` returned or owed for the class session an occurrence carries, on the seat the payment funds.
 * An obligation already recorded under the same key (a marker's drive, a retry) adds nothing. Refused when the
 * session has less room left than `paise`, or the seat was never sold that session.
 */
export async function recordSessionReturnTx(
  tx: Tx,
  args: {
    paymentId: string;
    occurrenceId: string;
    paise: number;
    kind: "REFUND" | "OWED_MARKER";
    sourceKey: string;
    refundId?: string;
  },
): Promise<SessionReturnOutcome> {
  await lockSessionReturnPaymentTx(tx, args.paymentId);
  const occurrence = await tx.appointmentOccurrence.findUnique({
    where: { id: args.occurrenceId },
    relationLoadStrategy: "join",
    select: {
      appointmentId: true,
      ordinal: true,
      appointment: { select: { classId: true } },
    },
  });
  if (!occurrence?.appointment.classId) return "untracked";
  const units = await seatUnitsTx(tx, args.paymentId);
  if (!units) return "untracked";
  if (units.appointmentId !== occurrence.appointmentId) {
    throw new Error(
      `Occurrence ${args.occurrenceId} is not on payment ${args.paymentId}'s class`,
    );
  }
  if (!units.sold.includes(occurrence.ordinal)) return "refused";
  await rebaseTx(tx, units);
  const [row] = await rowsTx(tx, units, [occurrence.ordinal]);
  if ((await heldUnderKeyTx(tx, row.id, args.sourceKey)) > 0) {
    return "recorded";
  }
  if (args.paise <= 0) return "recorded";
  const added = await addTx(tx, row, args.paise, {
    kind: args.kind,
    sourceKey: args.sourceKey,
    refundId: args.refundId ?? null,
  });
  return added ? "recorded" : "refused";
}

/** Splits `paise` over rows in proportion to their room, largest remainder first, then lowest number. */
function splitByRoom(rows: readonly LedgerRow[], paise: number): number[] {
  const rooms = rows.map((r) => r.capPaise - r.returnedPaise);
  const total = rooms.reduce((a, b) => a + b, 0);
  if (total === 0) return rows.map(() => 0);
  const parts = rooms.map((room) => Math.floor((paise * room) / total));
  let left = paise - parts.reduce((a, b) => a + b, 0);
  const order = rooms
    .map((room, i) => ({ i, rest: (paise * room) % total }))
    .sort((a, b) => b.rest - a.rest || rows[a.i].ordinal - rows[b.i].ordinal);
  for (const { i } of order) {
    if (left === 0) break;
    if (parts[i] < rooms[i]) {
      parts[i] += 1;
      left -= 1;
    }
  }
  return parts;
}

/**
 * A seat release settles these sessions and the seat's residue: `paise` is split over what each still has room for,
 * and each is closed at its new total, so no later door returns more of it. Null returns every one in full (a whole
 * credit restoration). A release already recorded under `sourceKey` adds nothing. Refused when `paise` is more than
 * the sessions have room for.
 */
export async function closeSeatSessionsTx(
  tx: Tx,
  args: {
    paymentId: string;
    /** The session numbers it settles; "all" for every one the seat was sold. */
    ordinals: readonly number[] | "all";
    paise: number | null;
    sourceKey: string;
    refundId?: string;
  },
): Promise<SessionReturnOutcome> {
  await lockSessionReturnPaymentTx(tx, args.paymentId);
  const units = await seatUnitsTx(tx, args.paymentId);
  if (!units) return "untracked";
  const [closed] = await tx.$queryRaw<{ id: string }[]>`
    SELECT e.id FROM "SessionReturnEntry" e JOIN "SessionReturn" s ON s.id = e."sessionReturnId"
    WHERE s."paymentId" = ${args.paymentId}::uuid AND e."kind" = 'SEAT_CLOSE'
      AND e."sourceKey" = ${keyBase(args.sourceKey)}
    LIMIT 1`;
  if (closed) return "recorded";
  const sessions =
    args.ordinals === "all"
      ? [...units.sold]
      : args.ordinals.filter((n) => units.sold.includes(n));
  if (sessions.length === 0) return "recorded";
  await rebaseTx(tx, units);
  const ordinals =
    units.residuePaise > 0 ? [RESIDUE_ORDINAL, ...sessions] : sessions;
  const rows = await rowsTx(tx, units, ordinals);
  const room = rows.reduce((sum, r) => sum + r.capPaise - r.returnedPaise, 0);
  const paise = args.paise ?? room;
  if (paise > room) return "refused";
  const parts = splitByRoom(rows, paise);
  for (const [i, row] of rows.entries()) {
    const added = await addTx(
      tx,
      row,
      parts[i],
      {
        kind: "SEAT_CLOSE",
        sourceKey: args.sourceKey,
        refundId: args.refundId ?? null,
      },
      true,
    );
    if (!added) return "refused";
  }
  return "recorded";
}

/**
 * An operator's credit return for `paise` of credit: it fills the candidate sessions in order, each up to its room,
 * then the residue. Refused when they cannot hold it all.
 */
export async function returnSessionCreditsTx(
  tx: Tx,
  args: {
    paymentId: string;
    candidates: readonly number[];
    paise: number;
    sourceKey: string;
    refundId: string;
  },
): Promise<SessionReturnOutcome> {
  await lockSessionReturnPaymentTx(tx, args.paymentId);
  const units = await seatUnitsTx(tx, args.paymentId);
  if (!units) return "untracked";
  await rebaseTx(tx, units);
  const sessions = args.candidates.filter((n) => units.sold.includes(n));
  const ordinals =
    units.residuePaise > 0 ? [...sessions, RESIDUE_ORDINAL] : sessions;
  const rows = await rowsTx(tx, units, ordinals);
  // rowsTx reads in number order; the residue is filled last.
  rows.sort(
    (a, b) =>
      Number(a.ordinal === RESIDUE_ORDINAL) -
        Number(b.ordinal === RESIDUE_ORDINAL) || a.ordinal - b.ordinal,
  );
  let left = args.paise;
  for (const row of rows) {
    if (left === 0) break;
    const take = Math.min(left, row.capPaise - row.returnedPaise);
    if (take <= 0) continue;
    if (
      !(await addTx(tx, row, take, {
        kind: "CREDIT_RETURN",
        sourceKey: args.sourceKey,
        refundId: args.refundId,
      }))
    ) {
      return "refused";
    }
    left -= take;
  }
  return left === 0 ? "recorded" : "refused";
}

/** Per row, what a refund's entries added and what they still hold. */
async function refundEntriesTx(tx: Tx, refundId: string) {
  const rows = await tx.$queryRaw<
    {
      id: string;
      paymentId: string;
      sourceKey: string;
      written: bigint;
      net: bigint;
    }[]
  >`
    SELECT s.id, s."paymentId", MIN(e."sourceKey") AS "sourceKey",
      SUM(CASE WHEN e."kind" IN ('REFUND', 'CREDIT_RETURN', 'SEAT_CLOSE') THEN e."deltaPaise" ELSE 0 END) AS written,
      SUM(e."deltaPaise") AS net
    FROM "SessionReturnEntry" e JOIN "SessionReturn" s ON s.id = e."sessionReturnId"
    WHERE e."refundId" = ${refundId}::uuid
    GROUP BY s.id, s."paymentId"
    ORDER BY s."ordinal"`;
  return rows.map((r) => ({
    id: r.id,
    paymentId: r.paymentId,
    sourceKey: r.sourceKey,
    written: Number(r.written),
    net: Number(r.net),
  }));
}

/** A refund that failed gives back what its own entries hold, in the transaction that fails it; an owed marker's entries stay. */
export async function giveBackSessionReturnsTx(
  tx: Tx,
  refundId: string,
): Promise<void> {
  const rows = await refundEntriesTx(tx, refundId);
  if (rows.length === 0) return;
  await lockSessionReturnPaymentTx(tx, rows[0].paymentId);
  for (const row of rows.filter((r) => r.net > 0)) {
    const [moved] = await tx.$queryRaw<{ returnedPaise: bigint }[]>`
      UPDATE "SessionReturn"
      SET "returnedPaise" = "returnedPaise" - ${row.net}::bigint, "updatedAt" = now()
      WHERE id = ${row.id}::uuid
      RETURNING "returnedPaise"`;
    await appendTx(tx, row.id, -row.net, Number(moved.returnedPaise), {
      kind: "GIVE_BACK",
      sourceKey: row.sourceKey,
      refundId,
    });
  }
}

/**
 * A failed refund the gateway now reports in flight or paid takes back what it gave back, in the transaction that
 * revives it. The money already left, so it never refuses: what no longer fits is left once for a person.
 */
export async function retakeSessionReturnsTx(
  tx: Tx,
  refundId: string,
): Promise<void> {
  const rows = await refundEntriesTx(tx, refundId);
  const owed = rows.filter((r) => r.written > r.net);
  if (owed.length === 0) return;
  await lockSessionReturnPaymentTx(tx, owed[0].paymentId);
  const units = await seatUnitsTx(tx, owed[0].paymentId);
  if (units) await rebaseTx(tx, units);
  let overPaise = 0;
  for (const row of owed) {
    const [now] = await tx.$queryRaw<
      { capPaise: bigint; returnedPaise: bigint }[]
    >`SELECT "capPaise", "returnedPaise" FROM "SessionReturn" WHERE id = ${row.id}::uuid`;
    const want = row.written - row.net;
    const take = Math.min(
      want,
      Number(now.capPaise) - Number(now.returnedPaise),
    );
    if (take > 0) {
      await addTx(tx, row, take, {
        kind: "RETAKE",
        sourceKey: row.sourceKey,
        refundId,
      });
    }
    overPaise += want - Math.max(take, 0);
  }
  if (overPaise <= 0) return;
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "PAYMENT",
    severity: "WARN",
    message: `Refund ${refundId} went through after its class sessions were returned another way: ${overPaise} paise was returned twice`,
    context: { refundId, paymentId: owed[0].paymentId, overPaise },
    correlationId: `${SESSION_RETURN_OVER_PREFIX}${refundId}`,
  });
}
