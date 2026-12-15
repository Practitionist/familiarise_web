/**
 * An administrator's two postings against an expert's debt (the EXPERT_RECEIVABLE balance): a repayment
 * the expert made by bank transfer, keyed on its bank reference so one transfer is recorded once, and a
 * write-off. Each runs inside the door's Serializable transaction, reads what is owed with `tx`, never
 * posts more than that, and stages the expert's bell. The ledger has no balance CHECK, so this read is
 * the guard.
 */
import type { Tx } from "@/lib/prisma";
import type { OpsDoorResult } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { z } from "zod";
import { idSchema } from "@/schemas/common/id";
import {
  LedgerReplayConflictError,
  postLedgerTxn,
  type PostLedgerTxnInput,
} from "@/lib/payments/ledger/post";
import {
  debtRepaidMessage,
  debtWrittenOffMessage,
} from "@/lib/dashboard/payout-failure-words";
import {
  EXPERT_DEBT_REPAYMENT_KEY_PREFIX,
  EXPERT_DEBT_WRITE_OFF_KEY_PREFIX,
  outstandingClawbackPaise,
} from "./clawback-recovery";
import { stageClawbackNotice } from "./clawback-notifications";

export type ExpertDebtRefusalCode =
  "NOTHING_OWED" | "EXCEEDS_OWED" | "REFERENCE_REUSED";

/** A posting the door refuses; nothing was written. */
export class ExpertDebtRefusal extends Error {
  constructor(
    readonly code: ExpertDebtRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "ExpertDebtRefusal";
  }
}

export interface ExpertDebtPosting {
  status: "recorded" | "replayed";
  owedBeforePaise: number;
  owedAfterPaise: number;
  transactionId: string;
}

/** The repayment journal's key: a bank reference names one transfer, whatever its case. */
export function expertDebtRepaymentKey(
  expertProfileId: string,
  bankReference: string,
): string {
  return `${EXPERT_DEBT_REPAYMENT_KEY_PREFIX}${expertProfileId}:${bankReference.trim().toUpperCase()}`;
}

export function expertDebtWriteOffKey(idempotencyKey: string): string {
  return `${EXPERT_DEBT_WRITE_OFF_KEY_PREFIX}${idempotencyKey}`;
}

/**
 * Posts one credit to the expert's receivable: a key already posted replays (the same amount) or is refused
 * as reused (any other); otherwise the amount must be above 0 and at most what is owed.
 */
async function postAgainstDebt(
  tx: Tx,
  input: {
    expertProfileId: string;
    amountPaise: number;
    journal: Omit<PostLedgerTxnInput, "postings" | "kind">;
    debit: PostLedgerTxnInput["postings"][number]["account"];
    event: "REPAID" | "WRITTEN_OFF";
  },
): Promise<ExpertDebtPosting> {
  const payee = {
    rail: "CONSULTANT" as const,
    expertProfileId: input.expertProfileId,
  };
  const owedBeforePaise = await outstandingClawbackPaise(tx, payee);
  const posting: PostLedgerTxnInput = {
    ...input.journal,
    kind: "EXPERT_DEBT",
    postings: [
      {
        account: input.debit,
        direction: "DEBIT",
        amountPaise: input.amountPaise,
      },
      {
        account: {
          kind: "EXPERT_RECEIVABLE",
          expertProfileId: input.expertProfileId,
        },
        direction: "CREDIT",
        amountPaise: input.amountPaise,
      },
    ],
  };
  const existing = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey: posting.idempotencyKey },
    select: { id: true },
  });
  if (!existing) {
    if (owedBeforePaise <= 0) {
      throw new ExpertDebtRefusal(
        "NOTHING_OWED",
        "This expert owes nothing, so there is nothing to record.",
      );
    }
    if (input.amountPaise > owedBeforePaise) {
      throw new ExpertDebtRefusal(
        "EXCEEDS_OWED",
        "This amount is more than the expert owes; record at most what is owed.",
      );
    }
  }
  let posted: { transactionId: string; created: boolean };
  try {
    posted = await postLedgerTxn(tx, posting, {
      replayConflictExpected: true,
    });
  } catch (err) {
    if (err instanceof LedgerReplayConflictError) {
      throw new ExpertDebtRefusal(
        "REFERENCE_REUSED",
        "This reference was already recorded for a different amount or expert.",
      );
    }
    throw err;
  }
  if (!posted.created) {
    return {
      status: "replayed",
      owedBeforePaise,
      owedAfterPaise: owedBeforePaise,
      transactionId: posted.transactionId,
    };
  }
  const owedAfterPaise = owedBeforePaise - input.amountPaise;
  await stageClawbackNotice(tx, {
    payee,
    journalId: posted.transactionId,
    event: input.event,
    amountPaise: input.amountPaise,
    message:
      input.event === "REPAID"
        ? debtRepaidMessage(input.amountPaise, owedAfterPaise)
        : debtWrittenOffMessage(input.amountPaise, owedAfterPaise),
  });
  return {
    status: "recorded",
    owedBeforePaise,
    owedAfterPaise,
    transactionId: posted.transactionId,
  };
}

/** The expert's bank transfer to the platform: `Dr CASH / Cr EXPERT_RECEIVABLE`, once per bank reference. */
export function recordExpertDebtRepaymentTx(
  tx: Tx,
  input: {
    expertProfileId: string;
    amountPaise: number;
    bankReference: string;
    receivedOn: string;
  },
): Promise<ExpertDebtPosting> {
  return postAgainstDebt(tx, {
    expertProfileId: input.expertProfileId,
    amountPaise: input.amountPaise,
    journal: {
      idempotencyKey: expertDebtRepaymentKey(
        input.expertProfileId,
        input.bankReference,
      ),
      description: `Expert debt repaid by bank transfer ${input.bankReference.trim().toUpperCase()} received ${input.receivedOn}`,
    },
    debit: { kind: "CASH" },
    event: "REPAID",
  });
}

/** Part or all of a debt the platform cancels: `Dr EXPERT_DEBT_WRITE_OFF / Cr EXPERT_RECEIVABLE`. */
export function writeOffExpertDebtTx(
  tx: Tx,
  input: {
    expertProfileId: string;
    amountPaise: number;
    idempotencyKey: string;
  },
): Promise<ExpertDebtPosting> {
  return postAgainstDebt(tx, {
    expertProfileId: input.expertProfileId,
    amountPaise: input.amountPaise,
    journal: {
      idempotencyKey: expertDebtWriteOffKey(input.idempotencyKey),
      description: "Expert debt written off",
    },
    debit: { kind: "EXPERT_DEBT_WRITE_OFF" },
    event: "WRITTEN_OFF",
  });
}

const debtRouteParamsSchema = z.object({ expertProfileId: idSchema });

/** The expert id a debt route names, parsed; a malformed one is refused 400 on every debt route. */
export function parseExpertDebtParams(
  params: unknown,
): string {
  const parsed = debtRouteParamsSchema.safeParse(params);
  if (!parsed.success) {
    throw new OpsRefusal(
      "INVALID_PARAMS",
      parsed.error.issues[0]?.message ?? "The expert id is not valid.",
      400,
    );
  }
  return parsed.data.expertProfileId;
}

/** The ops log target of a debt door: the expert the route names. */
export function opsExpertDebtTarget(params: Record<string, string>): {
  kind: string;
  id: string;
} {
  return { kind: "ExpertProfile", id: params.expertProfileId };
}

/**
 * Runs one debt posting for an administrator's door: the expert the route names must exist, a refusal is
 * the door's answer, and the ops log row carries what was owed before and after.
 */
export async function runExpertDebtDoor(
  tx: Tx,
  expertProfileId: string,
  doneStatus: "recorded" | "written_off",
  post: (expertProfileId: string) => Promise<ExpertDebtPosting>,
): Promise<OpsDoorResult> {
  const expert = await tx.expertProfile.findUnique({
    where: { id: parseExpertDebtParams({ expertProfileId }) },
    select: { id: true },
  });
  if (!expert) throw new OpsRefusal("NOT_FOUND", "Expert not found.", 404);
  let result: ExpertDebtPosting;
  try {
    result = await post(expert.id);
  } catch (err) {
    if (err instanceof ExpertDebtRefusal) {
      throw new OpsRefusal(err.code, err.message, 409);
    }
    throw err;
  }
  const status = result.status === "recorded" ? doneStatus : "replayed";
  return {
    target: { kind: "ExpertProfile", id: expert.id },
    before: { owedPaise: result.owedBeforePaise },
    after: {
      owedPaise: result.owedAfterPaise,
      status,
      transactionId: result.transactionId,
    },
    response: {
      status,
      owedBeforePaise: result.owedBeforePaise,
      owedAfterPaise: result.owedAfterPaise,
      transactionId: result.transactionId,
    },
  };
}
