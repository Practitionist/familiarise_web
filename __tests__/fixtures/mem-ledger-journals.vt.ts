/** Ledger transaction and account doubles that append each posted journal to `txns`. */
import { vi } from "vitest";
export function memLedgerJournals<T extends { idempotencyKey: string }>(
  txns: T[],
) {
  return {
    ledgerTransaction: {
      findUnique: vi.fn(
        async ({ where }: { where: { idempotencyKey: string } }) => {
          const i = txns.findIndex(
            (t) => t.idempotencyKey === where.idempotencyKey,
          );
          return i < 0 ? null : { id: `ltxn-${i}` };
        },
      ),
      create: vi.fn(async ({ data }: { data: T }) => {
        txns.push(data);
        return { id: `ltxn-${txns.length - 1}` };
      }),
    },
    ledgerAccount: {
      createMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
  };
}
