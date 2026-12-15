/**
 * The one writer of the class session return ledger (`SessionReturn` and its entries): a class seat's session gets
 * back at most its unit, whichever door returns it, by the CHECK in migration 20261215100000. Every call runs in the
 * transaction that returns the money or credit, and takes the payment rows' locks first, as the seat doors do. A
 * release of a whole roster costs a fixed number of statements, whatever its size.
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
const RESIDUE_ORDINAL = 0;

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

/** A session's row as a write reads it; `capPaise` is the lower of its cap and its unit, what it may hold now. */
type LedgerRow = {
  id: string;
  paymentId: string;
  ordinal: number;
  capPaise: number;
  returnedPaise: number;
};

type EntryKind =
  | "REFUND"
  | "OWED_MARKER"
  | "CREDIT_RETURN"
  | "SEAT_CLOSE"
  | "GIVE_BACK"
  | "RETAKE";

type Entry = {
  rowId: string;
  kind: EntryKind;
  deltaPaise: number;
  returnedTotalPaise: number;
  sourceKey: string;
  refundId: string | null;
};

/** Locks the payment rows in id order; every ledger write takes them before any session row, so racing doors queue in one order. */
export async function lockSessionReturnPaymentTx(
  tx: Tx,
  paymentId: string,
): Promise<void> {
  await lockPaymentsTx(tx, [paymentId]);
}

async function lockPaymentsTx(tx: Tx, paymentIds: readonly string[]) {
  const ids = [...new Set(paymentIds)];
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
}

/**
 * The class seat each payment funds, and its units from the payment as it stands: the price (a credit seat's
 * credit value) over the sessions sold, the remainder on the residue row. A payment that funds no class seat
 * storing its sessions is left out: the ledger does not track it.
 */
async function seatUnitsTx(
  tx: Tx,
  paymentIds: readonly string[],
): Promise<Map<string, SeatUnits>> {
  const units = new Map<string, SeatUnits>();
  const payments = (
    await tx.payment.findMany({
      where: { id: { in: [...new Set(paymentIds)] } },
      relationLoadStrategy: "join",
      select: {
        id: true,
        userId: true,
        amountPaise: true,
        paymentIntent: true,
        appointmentId: true,
        appointment: { select: { classId: true } },
      },
    })
  ).filter((p) => p.appointmentId && p.appointment?.classId);
  if (payments.length === 0) return units;
  const seats = await tx.appointmentParticipant.findMany({
    where: {
      role: "LEARNER",
      appointmentId: { in: payments.map((p) => p.appointmentId as string) },
      OR: [
        { paymentId: { in: payments.map((p) => p.id) } },
        { paymentId: null, userId: { in: payments.map((p) => p.userId) } },
      ],
    },
    select: {
      paymentId: true,
      userId: true,
      appointmentId: true,
      sessionsSold: true,
    },
  });
  const credit = payments.filter((p) => isFreeCreditIntent(p.paymentIntent));
  const creditValues = new Map<string, number>();
  if (credit.length > 0) {
    const sums = await tx.referralCreditUsage.groupBy({
      by: ["paymentId"],
      where: { paymentId: { in: credit.map((p) => p.id) } },
      _sum: { originalAmountPaise: true },
    });
    for (const s of sums) {
      creditValues.set(s.paymentId, Number(s._sum.originalAmountPaise ?? 0));
    }
  }
  for (const p of payments) {
    const seat =
      seats.find((s) => s.paymentId === p.id) ??
      seats.find(
        (s) =>
          s.paymentId === null &&
          s.userId === p.userId &&
          s.appointmentId === p.appointmentId,
      );
    const sold = [...new Set(seat?.sessionsSold ?? [])];
    if (sold.length === 0) continue;
    const valuePaise = isFreeCreditIntent(p.paymentIntent)
      ? (creditValues.get(p.id) ?? 0)
      : Number(p.amountPaise);
    const unitPaise = Math.floor(valuePaise / sold.length);
    units.set(p.id, {
      paymentId: p.id,
      appointmentId: p.appointmentId as string,
      sold,
      unitPaise,
      residuePaise: valuePaise - unitPaise * sold.length,
    });
  }
  return units;
}

const unitOf = (units: SeatUnits, ordinal: number) =>
  ordinal === RESIDUE_ORDINAL ? units.residuePaise : units.unitPaise;

/**
 * Brings every row of these payments to their units now. A session that already got back more than a lowered unit
 * keeps what it got as its unit, so nothing more of it is returnable and no other session's door is refused. An open
 * row's cap follows its unit; a closed row keeps the cap its release set, and a lowered unit limits it only while
 * lowered. Changes no returned total, so it writes no entry.
 */
async function rebaseTx(tx: Tx, all: readonly SeatUnits[]): Promise<void> {
  if (all.length === 0) return;
  await tx.$executeRaw`
    WITH v AS (
      SELECT * FROM unnest(${all.map((u) => u.paymentId)}::uuid[], ${all.map((u) => u.unitPaise)}::bigint[],
                           ${all.map((u) => u.residuePaise)}::bigint[]) AS v(pid, unit, residue)
    ), target AS (
      SELECT s.id, CASE WHEN s."ordinal" = 0 THEN v.residue ELSE v.unit END AS base,
        s."returnedPaise", s."capPaise", s."closedAt"
      FROM "SessionReturn" s JOIN v ON s."paymentId" = v.pid
    ), next AS (
      SELECT id,
        GREATEST(base, "returnedPaise") AS unit,
        CASE WHEN "closedAt" IS NULL THEN GREATEST(base, "returnedPaise") ELSE "capPaise" END AS cap
      FROM target
    )
    UPDATE "SessionReturn" AS s
    SET "unitPaise" = n.unit, "capPaise" = n.cap, "updatedAt" = now()
    FROM next n
    WHERE s.id = n.id AND (s."unitPaise" <> n.unit OR s."capPaise" <> n.cap)`;
}

/** The rows for these payments' session numbers, created at their units when absent, in two statements. */
async function rowsTx(
  tx: Tx,
  wanted: readonly { units: SeatUnits; ordinal: number }[],
): Promise<LedgerRow[]> {
  if (wanted.length === 0) return [];
  const pids = wanted.map((w) => w.units.paymentId);
  const ordinals = wanted.map((w) => w.ordinal);
  await tx.$executeRaw`
    INSERT INTO "SessionReturn" ("id", "paymentId", "appointmentId", "ordinal", "unitPaise", "capPaise", "updatedAt")
    SELECT uuidv7(), v.pid, v.aid, v.ord, v.unit, v.unit, now()
    FROM unnest(${pids}::uuid[], ${wanted.map((w) => w.units.appointmentId)}::uuid[], ${ordinals}::int[],
                ${wanted.map((w) => unitOf(w.units, w.ordinal))}::bigint[]) AS v(pid, aid, ord, unit)
    ON CONFLICT ("paymentId", "ordinal") DO NOTHING`;
  const rows = await tx.$queryRaw<
    {
      id: string;
      paymentId: string;
      ordinal: number;
      capPaise: bigint;
      returnedPaise: bigint;
    }[]
  >`
    SELECT s.id, s."paymentId", s."ordinal", LEAST(s."capPaise", s."unitPaise") AS "capPaise", s."returnedPaise"
    FROM "SessionReturn" s
    JOIN (SELECT DISTINCT * FROM unnest(${pids}::uuid[], ${ordinals}::int[]) AS u(pid, ord)) v
      ON s."paymentId" = v.pid AND s."ordinal" = v.ord
    ORDER BY s."paymentId", s."ordinal"`;
  return rows.map((r) => ({
    id: r.id,
    paymentId: r.paymentId,
    ordinal: r.ordinal,
    capPaise: Number(r.capPaise),
    returnedPaise: Number(r.returnedPaise),
  }));
}

/**
 * Adds each part to its row within the row's cap in one statement; a closing add also closes the row at its new
 * total. False when any row had no room, and then nothing of the transaction may commit.
 */
async function addTx(
  tx: Tx,
  parts: readonly { row: LedgerRow; paise: number }[],
  entry: {
    kind: EntryKind;
    sourceKeys: readonly string[];
    refundIds: readonly (string | null)[];
  },
  close: boolean,
): Promise<boolean> {
  if (parts.length === 0) return true;
  const ids = parts.map((p) => p.row.id);
  const paise = parts.map((p) => p.paise);
  const moved = close
    ? await tx.$queryRaw<{ id: string; returnedPaise: bigint }[]>`
        UPDATE "SessionReturn" AS s
        SET "returnedPaise" = s."returnedPaise" + v.part,
            "capPaise" = s."returnedPaise" + v.part,
            "closedAt" = COALESCE(s."closedAt", now()),
            "updatedAt" = now()
        FROM unnest(${ids}::uuid[], ${paise}::bigint[]) AS v(id, part)
        WHERE s.id = v.id AND s."returnedPaise" + v.part <= LEAST(s."capPaise", s."unitPaise")
        RETURNING s.id, s."returnedPaise"`
    : await tx.$queryRaw<{ id: string; returnedPaise: bigint }[]>`
        UPDATE "SessionReturn" AS s
        SET "returnedPaise" = s."returnedPaise" + v.part, "updatedAt" = now()
        FROM unnest(${ids}::uuid[], ${paise}::bigint[]) AS v(id, part)
        WHERE s.id = v.id AND s."returnedPaise" + v.part <= LEAST(s."capPaise", s."unitPaise")
        RETURNING s.id, s."returnedPaise"`;
  if (moved.length !== parts.length) return false;
  const totals = new Map(moved.map((m) => [m.id, Number(m.returnedPaise)]));
  await appendTx(
    tx,
    parts.flatMap((p, i) =>
      p.paise === 0 && entry.kind !== "SEAT_CLOSE"
        ? []
        : [
            {
              rowId: p.row.id,
              kind: entry.kind,
              deltaPaise: p.paise,
              returnedTotalPaise: totals.get(p.row.id) ?? 0,
              sourceKey: entry.sourceKeys[i],
              refundId: entry.refundIds[i],
            },
          ],
    ),
  );
  return true;
}

/** Appends entries in one statement; each carries its row's total after its change. */
async function appendTx(tx: Tx, entries: readonly Entry[]): Promise<void> {
  if (entries.length === 0) return;
  await tx.$executeRaw`
    INSERT INTO "SessionReturnEntry" ("id", "sessionReturnId", "kind", "deltaPaise", "returnedTotalPaise", "sourceKey", "refundId")
    SELECT uuidv7(), v.rid, v.kind::"SessionReturnKind", v.delta, v.total, v.skey, v.refund
    FROM unnest(${entries.map((e) => e.rowId)}::uuid[], ${entries.map((e) => e.kind)}::text[],
                ${entries.map((e) => e.deltaPaise)}::bigint[], ${entries.map((e) => e.returnedTotalPaise)}::bigint[],
                ${entries.map((e) => keyBase(e.sourceKey))}::text[], ${entries.map((e) => e.refundId)}::uuid[])
      AS v(rid, kind, delta, total, skey, refund)`;
}

/** The session an occurrence carries and the units of the class seat the payment funds, in one statement; null when untracked. */
async function sessionUnitsTx(
  tx: Tx,
  paymentId: string,
  occurrenceId: string,
): Promise<{ ordinal: number; units: SeatUnits } | null> {
  const [row] = await tx.$queryRaw<
    {
      ordinal: number;
      occurrenceAppointmentId: string;
      classId: string | null;
      paymentAppointmentId: string | null;
      amountPaise: bigint;
      paymentIntent: string;
      sessionsSold: number[] | null;
      creditPaise: bigint | null;
    }[]
  >`
    SELECT o."ordinal", o."appointmentId" AS "occurrenceAppointmentId", a."classId",
      p."appointmentId" AS "paymentAppointmentId", p."amountPaise", p."paymentIntent",
      COALESCE(
        (SELECT ap."sessionsSold" FROM "AppointmentParticipant" ap
          WHERE ap."appointmentId" = p."appointmentId" AND ap."role" = 'LEARNER' AND ap."paymentId" = p.id LIMIT 1),
        (SELECT ap."sessionsSold" FROM "AppointmentParticipant" ap
          WHERE ap."appointmentId" = p."appointmentId" AND ap."role" = 'LEARNER' AND ap."paymentId" IS NULL
            AND ap."userId" = p."userId" LIMIT 1)) AS "sessionsSold",
      (SELECT SUM(u."originalAmountPaise") FROM "ReferralCreditUsage" u WHERE u."paymentId" = p.id) AS "creditPaise"
    FROM "AppointmentOccurrence" o
    JOIN "Appointment" a ON a.id = o."appointmentId"
    JOIN "Payment" p ON p.id = ${paymentId}::uuid
    WHERE o.id = ${occurrenceId}::uuid`;
  if (!row?.classId) return null;
  const sold = [...new Set(row.sessionsSold ?? [])];
  if (!row.paymentAppointmentId || sold.length === 0) return null;
  if (row.paymentAppointmentId !== row.occurrenceAppointmentId) {
    throw new Error(
      `Occurrence ${occurrenceId} is not on payment ${paymentId}'s class`,
    );
  }
  const valuePaise = isFreeCreditIntent(row.paymentIntent)
    ? Number(row.creditPaise ?? 0)
    : Number(row.amountPaise);
  const unitPaise = Math.floor(valuePaise / sold.length);
  return {
    ordinal: row.ordinal,
    units: {
      paymentId,
      appointmentId: row.paymentAppointmentId,
      sold,
      unitPaise,
      residuePaise: valuePaise - unitPaise * sold.length,
    },
  };
}

/** One session's row, created at its unit when absent, with what the entries under `sourceKey` hold on it, in one statement. */
async function sessionRowTx(
  tx: Tx,
  units: SeatUnits,
  ordinal: number,
  sourceKey: string,
): Promise<LedgerRow & { heldUnderKeyPaise: number }> {
  const unit = unitOf(units, ordinal);
  const [row] = await tx.$queryRaw<
    {
      id: string;
      capPaise: bigint;
      returnedPaise: bigint;
      held: bigint | null;
    }[]
  >`
    INSERT INTO "SessionReturn" ("id", "paymentId", "appointmentId", "ordinal", "unitPaise", "capPaise", "updatedAt")
    VALUES (uuidv7(), ${units.paymentId}::uuid, ${units.appointmentId}::uuid, ${ordinal}, ${unit}::bigint, ${unit}::bigint, now())
    ON CONFLICT ("paymentId", "ordinal") DO UPDATE SET "updatedAt" = "SessionReturn"."updatedAt"
    RETURNING id, LEAST("capPaise", "unitPaise") AS "capPaise", "returnedPaise",
      (SELECT SUM(e."deltaPaise") FROM "SessionReturnEntry" e
        WHERE e."sessionReturnId" = "SessionReturn".id AND e."sourceKey" = ${keyBase(sourceKey)}) AS held`;
  return {
    id: row.id,
    paymentId: units.paymentId,
    ordinal,
    capPaise: Number(row.capPaise),
    returnedPaise: Number(row.returnedPaise),
    heldUnderKeyPaise: Number(row.held ?? 0),
  };
}

/**
 * Records `paise` returned or owed for the class session an occurrence carries, on the seat the payment funds.
 * An obligation already recorded under the same key (a marker's drive, a retry) adds nothing. Refused when the
 * session has less room left than `paise`, or the seat was never sold that session. `paymentLocked`: the caller
 * already holds the payment row.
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
    paymentLocked?: true;
  },
): Promise<SessionReturnOutcome> {
  if (!args.paymentLocked) await lockPaymentsTx(tx, [args.paymentId]);
  const session = await sessionUnitsTx(tx, args.paymentId, args.occurrenceId);
  if (!session) return "untracked";
  const { units, ordinal } = session;
  if (!units.sold.includes(ordinal)) return "refused";
  await rebaseTx(tx, [units]);
  const row = await sessionRowTx(tx, units, ordinal, args.sourceKey);
  if (row.heldUnderKeyPaise > 0 || args.paise <= 0) return "recorded";
  const added = await addTx(
    tx,
    [{ row, paise: args.paise }],
    {
      kind: args.kind,
      sourceKeys: [args.sourceKey],
      refundIds: [args.refundId ?? null],
    },
    false,
  );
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

/** One release's close: the sessions it settles, what it returns for them (null: all of it), and its key. */
export type SessionClose = {
  paymentId: string;
  /** The session numbers it settles; "all" for every one the seat was sold. */
  ordinals: readonly number[] | "all";
  paise: number | null;
  sourceKey: string;
  refundId?: string;
};

type PendingClose = {
  close: SessionClose;
  units: SeatUnits;
  ordinals: number[];
};

/** The closes still to write, with each one's rows; one already recorded under its key, or with no session, is answered "recorded". */
function pendingCloses(
  tracked: readonly SessionClose[],
  units: ReadonlyMap<string, SeatUnits>,
  done: readonly { paymentId: string; sourceKey: string }[],
  outcomes: Map<string, SessionReturnOutcome>,
): PendingClose[] {
  const pending: PendingClose[] = [];
  for (const close of tracked) {
    const seat = units.get(close.paymentId) as SeatUnits;
    const recorded = done.some(
      (d) =>
        d.paymentId === close.paymentId &&
        d.sourceKey === keyBase(close.sourceKey),
    );
    const sessions =
      close.ordinals === "all"
        ? [...seat.sold]
        : close.ordinals.filter((n) => seat.sold.includes(n));
    if (recorded || sessions.length === 0) {
      outcomes.set(close.paymentId, "recorded");
      continue;
    }
    pending.push({
      close,
      units: seat,
      ordinals:
        seat.residuePaise > 0 ? [RESIDUE_ORDINAL, ...sessions] : sessions,
    });
  }
  return pending;
}

/** Each close's split over its rows; a close with more than its rows have room for is answered "refused" and writes nothing. */
function closeParts(
  pending: readonly PendingClose[],
  rows: readonly LedgerRow[],
  outcomes: Map<string, SessionReturnOutcome>,
) {
  const parts: { row: LedgerRow; paise: number }[] = [];
  const sourceKeys: string[] = [];
  const refundIds: (string | null)[] = [];
  for (const { close, ordinals } of pending) {
    const own = rows.filter(
      (r) => r.paymentId === close.paymentId && ordinals.includes(r.ordinal),
    );
    const room = own.reduce((sum, r) => sum + r.capPaise - r.returnedPaise, 0);
    const paise = close.paise ?? room;
    if (paise > room) {
      outcomes.set(close.paymentId, "refused");
      continue;
    }
    for (const [i, part] of splitByRoom(own, paise).entries()) {
      parts.push({ row: own[i], paise: part });
      sourceKeys.push(close.sourceKey);
      refundIds.push(close.refundId ?? null);
    }
    outcomes.set(close.paymentId, "recorded");
  }
  return { parts, sourceKeys, refundIds };
}

/**
 * Seat releases settle these sessions and each seat's residue: a release's `paise` is split over what its sessions
 * still have room for, and each is closed at its new total, so no later door returns more of it. A release already
 * recorded under its key adds nothing. Refused when `paise` is more than the sessions have room for; the caller
 * then rolls its transaction back. A fixed number of statements, whatever the count.
 */
export async function closeSeatSessionsManyTx(
  tx: Tx,
  closes: readonly SessionClose[],
): Promise<Map<string, SessionReturnOutcome>> {
  const outcomes = new Map<string, SessionReturnOutcome>();
  if (closes.length === 0) return outcomes;
  await lockPaymentsTx(
    tx,
    closes.map((c) => c.paymentId),
  );
  const units = await seatUnitsTx(
    tx,
    closes.map((c) => c.paymentId),
  );
  const tracked = closes.filter((c) => units.has(c.paymentId));
  for (const c of closes) {
    if (!units.has(c.paymentId)) outcomes.set(c.paymentId, "untracked");
  }
  if (tracked.length === 0) return outcomes;
  const done = await tx.$queryRaw<{ paymentId: string; sourceKey: string }[]>`
    SELECT DISTINCT s."paymentId", e."sourceKey" FROM "SessionReturnEntry" e
    JOIN "SessionReturn" s ON s.id = e."sessionReturnId"
    WHERE e."kind" = 'SEAT_CLOSE'
      AND s."paymentId" = ANY(${tracked.map((c) => c.paymentId)}::uuid[])
      AND e."sourceKey" = ANY(${tracked.map((c) => keyBase(c.sourceKey))}::text[])`;
  const pending = pendingCloses(tracked, units, done, outcomes);
  if (pending.length === 0) return outcomes;
  await rebaseTx(
    tx,
    pending.map((p) => p.units),
  );
  const rows = await rowsTx(
    tx,
    pending.flatMap((p) =>
      p.ordinals.map((ordinal) => ({ units: p.units, ordinal })),
    ),
  );
  const { parts, sourceKeys, refundIds } = closeParts(pending, rows, outcomes);
  if (
    !(await addTx(
      tx,
      parts,
      { kind: "SEAT_CLOSE", sourceKeys, refundIds },
      true,
    ))
  ) {
    throw new Error("A session return row changed under its payment's lock");
  }
  return outcomes;
}

/** {@link closeSeatSessionsManyTx} for one release. */
export async function closeSeatSessionsTx(
  tx: Tx,
  close: SessionClose,
): Promise<SessionReturnOutcome> {
  const outcomes = await closeSeatSessionsManyTx(tx, [close]);
  return outcomes.get(close.paymentId) ?? "untracked";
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
  await lockPaymentsTx(tx, [args.paymentId]);
  const units = (await seatUnitsTx(tx, [args.paymentId])).get(args.paymentId);
  if (!units) return "untracked";
  await rebaseTx(tx, [units]);
  const sessions = [
    ...new Set(args.candidates.filter((n) => units.sold.includes(n))),
  ];
  const ordinals =
    units.residuePaise > 0 ? [...sessions, RESIDUE_ORDINAL] : sessions;
  const rows = await rowsTx(
    tx,
    ordinals.map((ordinal) => ({ units, ordinal })),
  );
  // The candidates in their order, then the residue.
  const ordered = ordinals.flatMap((n) => rows.filter((r) => r.ordinal === n));
  const parts: { row: LedgerRow; paise: number }[] = [];
  let left = args.paise;
  for (const row of ordered) {
    const take = Math.min(left, row.capPaise - row.returnedPaise);
    if (take <= 0) continue;
    parts.push({ row, paise: take });
    left -= take;
  }
  if (left > 0) return "refused";
  const added = await addTx(
    tx,
    parts,
    {
      kind: "CREDIT_RETURN",
      sourceKeys: parts.map(() => args.sourceKey),
      refundIds: parts.map(() => args.refundId),
    },
    false,
  );
  return added ? "recorded" : "refused";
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
  const held = (await refundEntriesTx(tx, refundId)).filter((r) => r.net > 0);
  if (held.length === 0) return;
  await giveBackHeldTx(tx, refundId, held);
}

/**
 * A reservation the gateway's own refund row replaced hands what it holds to that row before it is deleted: given
 * back under the reservation's id and recorded again under the row's, so the row's failure or revival finds it.
 */
export async function moveSessionReturnsTx(
  tx: Tx,
  fromRefundId: string,
  toRefundId: string,
): Promise<void> {
  const held = (await refundEntriesTx(tx, fromRefundId)).filter(
    (r) => r.net > 0,
  );
  if (held.length === 0) return;
  const after = await giveBackHeldTx(tx, fromRefundId, held);
  const added = await addTx(
    tx,
    held.map((r) => ({
      row: {
        id: r.id,
        paymentId: r.paymentId,
        ordinal: 0,
        capPaise: 0,
        returnedPaise: after.get(r.id) ?? 0,
      },
      paise: r.net,
    })),
    {
      kind: "REFUND",
      sourceKeys: held.map((r) => r.sourceKey),
      refundIds: held.map(() => toRefundId),
    },
    false,
  );
  if (!added) {
    throw new Error(
      `Refund ${toRefundId} could not take over the class sessions refund ${fromRefundId} held`,
    );
  }
}

/** Gives back what each row holds for one refund; answers each row's total after. */
async function giveBackHeldTx(
  tx: Tx,
  refundId: string,
  held: readonly {
    id: string;
    paymentId: string;
    sourceKey: string;
    net: number;
  }[],
): Promise<Map<string, number>> {
  await lockPaymentsTx(tx, [held[0].paymentId]);
  const moved = await tx.$queryRaw<{ id: string; returnedPaise: bigint }[]>`
    UPDATE "SessionReturn" AS s
    SET "returnedPaise" = s."returnedPaise" - v.back, "updatedAt" = now()
    FROM unnest(${held.map((r) => r.id)}::uuid[], ${held.map((r) => r.net)}::bigint[]) AS v(id, back)
    WHERE s.id = v.id
    RETURNING s.id, s."returnedPaise"`;
  const totals = new Map(moved.map((m) => [m.id, Number(m.returnedPaise)]));
  await appendTx(
    tx,
    held.map((r) => ({
      rowId: r.id,
      kind: "GIVE_BACK" as const,
      deltaPaise: -r.net,
      returnedTotalPaise: totals.get(r.id) ?? 0,
      sourceKey: r.sourceKey,
      refundId,
    })),
  );
  return totals;
}

/**
 * A failed refund the gateway now reports in flight or paid takes back what it gave back, in the transaction that
 * revives it, as far as the sessions have room: the money may already have left, so it never refuses. Only a paid
 * refund (`settled`) leaves what still does not fit, once, for a person; one back in flight may yet fail again.
 */
export async function retakeSessionReturnsTx(
  tx: Tx,
  refundId: string,
  opts: { settled: boolean },
): Promise<void> {
  const owed = (await refundEntriesTx(tx, refundId)).filter(
    (r) => r.written > r.net,
  );
  if (owed.length === 0) return;
  const paymentId = owed[0].paymentId;
  await lockPaymentsTx(tx, [paymentId]);
  const units = (await seatUnitsTx(tx, [paymentId])).get(paymentId);
  if (units) await rebaseTx(tx, [units]);
  const { parts, sourceKeys, overPaise } = await retakePartsTx(
    tx,
    paymentId,
    owed,
  );
  await addTx(
    tx,
    parts,
    { kind: "RETAKE", sourceKeys, refundIds: parts.map(() => refundId) },
    false,
  );
  if (opts.settled && overPaise > 0) {
    await reportReturnedTwiceTx(tx, refundId, paymentId, overPaise);
  }
}

/** What each owed row can take back now, and what does not fit. */
async function retakePartsTx(
  tx: Tx,
  paymentId: string,
  owed: readonly {
    id: string;
    sourceKey: string;
    written: number;
    net: number;
  }[],
) {
  const now = await tx.$queryRaw<
    { id: string; ordinal: number; capPaise: bigint; returnedPaise: bigint }[]
  >`SELECT id, "ordinal", LEAST("capPaise", "unitPaise") AS "capPaise", "returnedPaise" FROM "SessionReturn" WHERE id = ANY(${owed.map((r) => r.id)}::uuid[])`;
  const parts: { row: LedgerRow; paise: number }[] = [];
  const sourceKeys: string[] = [];
  let overPaise = 0;
  for (const r of owed) {
    const current = now.find((n) => n.id === r.id);
    if (!current) continue;
    const row: LedgerRow = {
      id: r.id,
      paymentId,
      ordinal: current.ordinal,
      capPaise: Number(current.capPaise),
      returnedPaise: Number(current.returnedPaise),
    };
    const want = r.written - r.net;
    const take = Math.max(0, Math.min(want, row.capPaise - row.returnedPaise));
    if (take > 0) {
      parts.push({ row, paise: take });
      sourceKeys.push(r.sourceKey);
    }
    overPaise += want - take;
  }
  return { parts, sourceKeys, overPaise };
}

/** The one item for a person when a paid refund's sessions were returned another way meanwhile. */
async function reportReturnedTwiceTx(
  tx: Tx,
  refundId: string,
  paymentId: string,
  overPaise: number,
): Promise<void> {
  const correlationId = `${SESSION_RETURN_OVER_PREFIX}${refundId}`;
  const told = await tx.systemEvent.findFirst({
    where: { correlationId },
    select: { id: true },
  });
  if (told) return;
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "PAYMENT",
    severity: "WARN",
    message: `Refund ${refundId} went through after its class sessions were returned another way: ${overPaise} paise was returned twice`,
    context: { refundId, paymentId, overPaise },
    correlationId,
  });
}
