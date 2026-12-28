/**
 * The audit row of a change an operator makes on a route its owner also uses.
 * The owner's own change writes no row; a back-office-only route uses `withOpsAction`.
 */

import type { Prisma } from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { reportSentryError } from "@/lib/observability/report";
import type { OpsActionInput } from "./ops-action-log";
import { NO_REASON_GIVEN } from "./ops-reason";
import { refusalCode } from "./ops-refusal-error";

interface RouteUser {
  id: string;
  role?: string | null;
}

/** What changed. `before` and `after` hold ids, states, dates and field names, never what a person wrote. */
type OperatorChange = Pick<
  OpsActionInput,
  "surface" | "action" | "targetKind" | "targetId" | "before" | "after"
>;

/** Writes the row on the change's own transaction, only when an operator made the change. */
export async function recordOperatorChange(
  tx: Pick<Tx, "opsActionLog">,
  user: RouteUser,
  change: OperatorChange,
): Promise<void> {
  if (!isBackofficeRole(user.role)) return;
  // Loaded on use: the ops log module reaches the refund doors, which the owners' routes do not need.
  const { recordOpsAction } = await import("./ops-action-log");
  await recordOpsAction(tx, {
    ...change,
    actorUserId: user.id,
    actorRole: String(user.role),
    reason: NO_REASON_GIVEN,
  });
}

/** Runs one write; an operator's runs with its row in one transaction, an owner's as it stands. */
export async function writeAsOwnerOrOperator<T>(
  user: RouteUser,
  write: (db: Tx) => Promise<T>,
  changeOf: (result: T) => OperatorChange,
): Promise<T> {
  if (!isBackofficeRole(user.role)) return write(prisma);
  return prisma.$transaction(async (tx) => {
    const result = await write(tx);
    await recordOperatorChange(tx, user, changeOf(result));
    return result;
  });
}

type VendorChange = Omit<OperatorChange, "after"> & {
  after?: Prisma.InputJsonObject;
};

/** The row of a vendor change already made: a lost row pages rather than failing the answer. */
export async function recordVendorChange(
  user: RouteUser,
  change: VendorChange,
  outcome: { status: "SUCCEEDED" } | { status: "FAILED"; code: string },
): Promise<void> {
  await recordOperatorChange(prisma, user, {
    ...change,
    after: { ...change.after, ...outcome },
  }).catch((logErr: unknown) =>
    reportSentryError(logErr, { subsystem: "admin", op: "ops-log" }),
  );
}

/**
 * Runs an operator's vendor call, which no transaction can hold, and writes its row
 * right after: `after.status` is SUCCEEDED or FAILED, as on a gateway door.
 */
export async function callAsOperator<T>(
  user: RouteUser,
  change: VendorChange,
  call: () => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await call();
  } catch (error) {
    await recordVendorChange(user, change, {
      status: "FAILED",
      code: refusalCode(error),
    });
    throw error;
  }
  await recordVendorChange(user, change, { status: "SUCCEEDED" });
  return result;
}
