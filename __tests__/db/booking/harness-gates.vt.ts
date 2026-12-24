/**
 * Pause points for the database tier: a transaction waits at a named point on
 * its own connection until a second connection, held by the test, lets it go.
 * Kept free of app imports, so a jest.mock factory can load it.
 */
import { vi } from "vitest";
import { Client } from "pg";
import type { Tx } from "../../../lib/prisma";

/** The named points a test can hold a transaction at. */
const GATE_KEYS = {
  /** A release door, after it locked the payment and read its refunds, before it stamps. */
  release: "guard-race:release",
  /** A refund rail's reservation, after its reads and before it writes the Refund row. */
  refund: "guard-race:refund",
} as const;
type GateName = keyof typeof GATE_KEYS;

/** The payment each point is armed for: the next transaction to reach it on that payment waits, once. */
export const gates: Record<GateName, string | null> = {
  release: null,
  refund: null,
};

/** Waits at `name` when it is armed for one of `paymentIds`, on the transaction's own connection, until the holder lets it go. */
async function pass(
  tx: Tx,
  name: GateName,
  paymentIds: readonly string[],
): Promise<void> {
  const armed = gates[name];
  if (armed === null || !paymentIds.includes(armed)) return;
  gates[name] = null;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${GATE_KEYS[name]}, 42))`;
}

type TopUpHold = typeof import("../../../lib/backoffice/top-up-hold");
type TopUpAttribution =
  typeof import("../../../lib/payments/operations/top-up-attribution");

/** `lib/backoffice/top-up-hold` with the release gate in front of the share's top-up settlement. */
export async function releaseGateMock(): Promise<object> {
  const actual = await vi.importActual<TopUpHold>(
    "../../../lib/backoffice/top-up-hold",
  );
  return {
    ...actual,
    settleTopUpsIntoSeatSharesTx: async (
      tx: Tx,
      ...rest: Parameters<TopUpHold["settleTopUpsIntoSeatSharesTx"]> extends [
        unknown,
        ...infer R,
      ]
        ? R
        : never
    ) => {
      await pass(
        tx,
        "release",
        rest[0].map((seat) => seat.paymentId),
      );
      return actual.settleTopUpsIntoSeatSharesTx(tx, ...rest);
    },
  };
}

/** `top-up-attribution` with the refund gate in front of a rail's top-up attribution. */
export async function refundGateMock(): Promise<object> {
  const actual = await vi.importActual<TopUpAttribution>(
    "../../../lib/payments/operations/top-up-attribution",
  );
  return {
    ...actual,
    paysTopUpsTx: async (
      tx: Tx,
      ...rest: Parameters<TopUpAttribution["paysTopUpsTx"]> extends [
        unknown,
        ...infer R,
      ]
        ? R
        : never
    ) => {
      await pass(tx, "refund", [rest[0]]);
      return actual.paysTopUpsTx(tx, ...rest);
    },
  };
}

/** A second connection that holds the gates and watches who waits on whom. */
export async function gateHolder() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const until = async (sql: string, args: unknown[], what: string) => {
    for (let i = 0; i < 1_000; i += 1) {
      const { rows } = await client.query<{ pid: number | null }>(sql, args);
      const pid = rows[0]?.pid ?? null;
      if (pid !== null) return pid;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`nothing came to wait: ${what}`);
  };
  return {
    hold: async (name: GateName, paymentId: string) => {
      gates[name] = paymentId;
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 42))", [
        GATE_KEYS[name],
      ]);
    },
    letGo: (name: GateName) =>
      client.query("SELECT pg_advisory_unlock(hashtextextended($1, 42))", [
        GATE_KEYS[name],
      ]),
    /** The backend waiting at a gate this holder holds. */
    waiterAtGate: () =>
      until(
        `SELECT pid FROM pg_locks
         WHERE locktype = 'advisory' AND NOT granted
           AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1`,
        [],
        "a transaction at the gate",
      ),
    /** The backend waiting on a row lock `blocker` holds, and the statement it waits in. */
    waiterBehind: async (blocker: number) => {
      const pid = await until(
        `SELECT pid FROM pg_stat_activity
         WHERE $1::int = ANY(pg_blocking_pids(pid)) LIMIT 1`,
        [blocker],
        "a transaction behind the release door's row lock",
      );
      const { rows } = await client.query<{ query: string }>(
        "SELECT query FROM pg_stat_activity WHERE pid = $1",
        [pid],
      );
      return { pid, query: rows[0]?.query ?? "" };
    },
    end: () => client.end(),
  };
}
