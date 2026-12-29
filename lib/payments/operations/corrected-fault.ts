/**
 * Staff rule again on who lost a session after its refund already took or left the pay the bank had for it. The
 * expert's and the organisation's money then stands as if the later ruling had been the first one.
 * See docs/booking/30-pay-for-a-session-not-held.md.
 */
import {
  sessionPayGivenBackMessage,
  sessionPayTakenMessage,
} from "@/lib/dashboard/payout-failure-words";
import { formatNotificationDateTime } from "@/lib/novu/humanize";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { cancelUnsentRecoveries } from "@/lib/payments/payouts/cancel-open-payouts";
import { stageClawbackNotice } from "@/lib/payments/payouts/clawback-notifications";
import {
  clawbackBalancePaise,
  type ClawbackPayee,
} from "@/lib/payments/payouts/clawback-recovery";
import { allocateCycleClawback } from "@/lib/payments/payouts/earnings-reversal";
import {
  type KeptPay,
  lessKept,
  postKeptPayCorrected,
  readKeptPay,
} from "@/lib/payments/payouts/kept-pay";
import { stopPayoutsForRefundTx } from "@/lib/payments/payouts/payment-hold";
import {
  moveSessionPay,
  payableOf,
  readSessionPay,
  recordTakenSessionPay,
  type SessionPayPart,
} from "@/lib/payments/payouts/session-pay";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import type { Tx } from "@/lib/prisma";
import { GOODWILL_NAME_PREFIX, sessionsPaidBy } from "./platform-miss";
import { PAYMENT_SHARES_INCLUDE, takeShares } from "./share-reversal";

const CANCEL_REASON =
  "Cancelled: a corrected ruling changed what the payee owes";

/** The pay is on its way to the bank, so whose it is cannot change until the bank answers; nothing is written. */
export class SessionPayInFlightError extends OpsRefusal {
  constructor() {
    super(
      "SESSION_PAY_ON_ITS_WAY",
      "The pay for this session is on its way to the bank, so who was at fault can't change yet. Nothing was changed. Try again once the bank has answered.",
    );
    this.name = "SessionPayInFlightError";
  }
}

const readPayment = (tx: Tx, id: string) =>
  tx.payment.findUniqueOrThrow({
    relationLoadStrategy: "join",
    where: { id },
    include: PAYMENT_SHARES_INCLUDE,
  });
type SharedPayment = Awaited<ReturnType<typeof readPayment>>;

type Sessions = Awaited<ReturnType<typeof sessionsPaidBy>>;

const payeeKey = (payee: ClawbackPayee) =>
  payee.rail === "EXPERT" ? payee.expertProfileId : payee.organizationId;

/** Whether the bank has the payout's money; one that still travels refuses the correction. Locked, so no return of it is missed. */
async function bankHas(
  tx: Tx,
  rail: ClawbackPayee["rail"],
  id: string,
): Promise<boolean> {
  const [{ status }] =
    rail === "EXPERT"
      ? await tx.$queryRaw<{ status: string }[]>`
          SELECT "status"::text AS "status" FROM "ExpertPayout" WHERE id = ${id}::uuid FOR SHARE`
      : await tx.$queryRaw<{ status: string }[]>`
          SELECT "status"::text AS "status" FROM "OrganizationPayout" WHERE id = ${id}::uuid FOR SHARE`;
  if (status === "COMPLETED") return true;
  if (["PENDING", "APPROVED", "PROCESSING"].includes(status)) {
    throw new SessionPayInFlightError();
  }
  return false;
}

/** Whether a ruling so moves the part: another side bears it now, and the bank has it. */
const moves = async (tx: Tx, part: SessionPayPart, byPlatform: boolean) =>
  part.borne !== byPlatform &&
  (await bankHas(tx, part.payee.rail, part.payoutId));

/** The parts each session's ruling moves, one payee's of one session together, and one notice for them. */
async function moveParts(
  tx: Tx,
  parts: readonly SessionPayPart[],
  sessions: Sessions,
): Promise<boolean> {
  const groups = new Map<string, SessionPayPart[]>();
  for (const part of parts) {
    const session = sessions.get(part.name);
    if (!session || !(await moves(tx, part, session.byPlatform))) continue;
    const key = `${payeeKey(part.payee)}:${session.occurrenceId}`;
    groups.set(key, [...(groups.get(key) ?? []), part]);
  }
  for (const own of groups.values()) {
    const [{ payee, borne, name, payoutId }] = own;
    const given = !borne;
    if (given) {
      const back = own.reduce(
        (sum, part) => sum + part.paise - (part.taxPaise ?? 0),
        0,
      );
      if ((await clawbackBalancePaise(tx, payee)) < back) {
        await cancelUnsentRecoveries(tx, payee, CANCEL_REASON);
      }
    }
    const moved = [];
    for (const part of own) {
      moved.push(await moveSessionPay(tx, part, given ? "platform" : "payee"));
    }
    const debtPaise = moved.reduce((sum, m) => sum + m.debtPaise, 0);
    const balancePaise = await clawbackBalancePaise(tx, payee);
    const sessionWhen = whenOf(sessions, name);
    const organisation = payee.rail === "ORG";
    const owedPaise = Math.min(debtPaise, Math.max(0, balancePaise));
    await stageClawbackNotice(tx, {
      payee,
      journalId: moved[0].journalId,
      event: given ? "VOIDED" : "RAISED",
      amountPaise: debtPaise,
      // Only a debt names its payout, which also sends its email.
      ...(!given && owedPaise > 0 ? { payoutId } : {}),
      message: given
        ? sessionPayGivenBackMessage({
            sessionWhen,
            organisation,
            givenPaise: debtPaise,
            toSendPaise: Math.min(debtPaise, Math.max(0, -balancePaise)),
          })
        : sessionPayTakenMessage({
            sessionWhen,
            organisation,
            owedPaise,
            unsentPaise: debtPaise - owedPaise,
          }),
    });
  }
  return groups.size > 0;
}

const whenOf = (sessions: Sessions, name: string) =>
  formatNotificationDateTime(sessions.get(name)?.startsAt) ?? "a past date";

/** What each share gives back when `kept` is the payee's to bear: shares not sent first, then the ones it was left on. */
function takesOf(
  payment: SharedPayment,
  mine: readonly KeptPay[],
  kept: readonly KeptPay[],
) {
  const keptOn = (id: string) =>
    mine.reduce((sum, k) => sum + (k.shareId === id ? k.paise : 0), 0);
  const expert = new Map<string, number>();
  const org = new Map<string, number>();
  const experts = lessKept(payment.earnings, kept);
  const groups = new Map<string, typeof experts>();
  for (const row of experts) {
    const key = row.cycleOrdinal === null ? row.id : row.expertProfileId;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    let left = group.reduce((sum, row) => sum + keptOn(row.id), 0);
    const unsent = group.filter(
      (r) => r.status !== "PAID" && r.status !== "BATCHED",
    );
    for (const { id, absorbPaise } of allocateCycleClawback(unsent, left)) {
      expert.set(id, absorbPaise);
      left -= absorbPaise;
    }
    for (const { id } of group) {
      const paise = Math.min(left, keptOn(id));
      if (paise > 0) expert.set(id, paise);
      left -= paise;
    }
  }
  for (const { id } of payment.organizationEarnings) {
    if (keptOn(id) > 0) org.set(id, keptOn(id));
  }
  return { expert, org };
}

/**
 * Pay the platform had left with its payees for one refund, now the expert's to bear: it comes off their shares by the
 * rules of a refund ruled so from the start, and is recorded so that a later ruling can give it back.
 */
async function takeKeptPay(
  tx: Tx,
  paymentId: string,
  name: string,
  mine: readonly KeptPay[],
  sessions: Sessions,
): Promise<void> {
  await stopPayoutsForRefundTx(tx, paymentId);
  for (const kept of mine) await postKeptPayCorrected(tx, kept);
  const payment = await readPayment(tx, paymentId);
  const takes = takesOf(payment, mine, await readKeptPay(tx, [paymentId]));
  const isCover = name.startsWith(GOODWILL_NAME_PREFIX);
  const sessionWhen = whenOf(sessions, name);
  const payees = [
    ...payment.earnings.map((e) => ({
      id: e.id,
      payoutId: e.payoutId,
      takes: takes.expert,
      payee: {
        rail: "EXPERT" as const,
        expertProfileId: e.expertProfileId,
      },
    })),
    ...payment.organizationEarnings.map((o) => ({
      id: o.id,
      payoutId: o.orgPayoutId,
      takes: takes.org,
      payee: { rail: "ORG" as const, organizationId: o.organizationId },
    })),
  ];
  const unsentPaise = (payee: ClawbackPayee) =>
    payees.reduce(
      (sum, p) =>
        payeeKey(p.payee) === payeeKey(payee) && !p.payoutId
          ? sum + (p.takes.get(p.id) ?? 0)
          : sum,
      0,
    );
  const taken = await takeShares(tx, payment, takes, {
    source: isCover
      ? { cause: "GOODWILL_COVERED" }
      : { cause: "REFUND", refundId: name },
    refundId: isCover ? undefined : name,
    key: `corrected:${name}`,
    amountPaise: mine.reduce((sum, k) => sum + k.paise, 0),
    reason: "a corrected ruling blames the expert for the session",
    debtMessage: (owedPaise, rail) =>
      sessionPayTakenMessage({
        sessionWhen,
        organisation: rail === "ORG",
        owedPaise,
        unsentPaise: 0,
      }),
  });
  const told = new Set<string>();
  for (const { id, payee, payoutId, ...share } of payees) {
    const applied =
      payee.rail === "EXPERT"
        ? taken.appliedByEarning
        : taken.appliedByOrgEarning;
    const paise = applied.get(id) ?? 0;
    if (!share.takes.has(id) || paise <= 0) continue;
    const posted = await postLedgerTxn(tx, {
      idempotencyKey: `kept-pay-taken:${name}:${id}`,
      kind: "REFUND",
      paymentId,
      payoutId,
      description: `A corrected ruling blames the expert: ${paise} paise of this share is taken back`,
      postings: [
        { account: payableOf(payee), direction: "DEBIT", amountPaise: paise },
        {
          account: { kind: "PLATFORM_FEE" },
          direction: "CREDIT",
          amountPaise: paise,
        },
      ],
    });
    // Its debt told a payee whose sent share gave; pay not sent yet leaves no debt to tell of.
    const key = payeeKey(payee);
    if (payoutId || told.has(key)) continue;
    told.add(key);
    await stageClawbackNotice(tx, {
      payee,
      journalId: posted.transactionId,
      event: "RAISED",
      amountPaise: unsentPaise(payee),
      message: sessionPayTakenMessage({
        sessionWhen,
        organisation: payee.rail === "ORG",
        owedPaise: 0,
        unsentPaise: unsentPaise(payee),
      }),
    });
  }
  await recordTakenSessionPay(tx, {
    paymentId,
    name,
    parts: mine.flatMap(({ shareId, paise }) => {
      const share = payees.find((p) => p.id === shareId);
      if (!share?.payoutId) return [];
      const applied =
        share.payee.rail === "EXPERT"
          ? taken.appliedByEarning
          : taken.appliedByOrgEarning;
      return [
        {
          rail: share.payee.rail,
          payeeId: payeeKey(share.payee),
          shareId,
          payoutId: share.payoutId,
          paise,
          ownPaise: Math.min(paise, applied.get(shareId) ?? 0),
          taxPaise: taken.taxBack.get(shareId) ?? 0,
        },
      ];
    }),
  });
}

/**
 * Brings every payment of a session to its ruling as it stands now; a ruling the money already follows moves nothing.
 * The caller has written the ruling and locked these payments. True when money moved, so the caller dates the shares
 * again.
 */
export async function followCorrectedFault(
  tx: Tx,
  paymentIds: readonly string[],
): Promise<boolean> {
  let changed = false;
  const inIdOrder = [...paymentIds].sort((a, b) => (a < b ? -1 : 1));
  for (const paymentId of inIdOrder) {
    const parts = await readSessionPay(tx, paymentId);
    const kept = await readKeptPay(tx, [paymentId]);
    if (parts.length + kept.length === 0) continue;
    const sessions = await sessionsPaidBy(tx, [
      ...new Set([...parts, ...kept].map((p) => p.name)),
    ]);
    const blamed = kept.filter(
      (k) => sessions.get(k.name)?.byPlatform === false,
    );
    const names = new Set(blamed.map((k) => k.name));
    if (names.size > 0) await refuseInFlight(tx, paymentId, blamed);
    for (const name of names) {
      await takeKeptPay(
        tx,
        paymentId,
        name,
        blamed.filter((k) => k.name === name),
        sessions,
      );
    }
    const moved = await moveParts(tx, parts, sessions);
    changed ||= moved || names.size > 0;
  }
  return changed;
}

/**
 * What {@link followCorrectedFault} would move on each payment were this session ruled so; for the staff limits. Writes
 * nothing, and refuses as the ruling would while the bank has not answered.
 */
export async function correctedPayPaise(
  tx: Tx,
  paymentIds: readonly string[],
  ruling: { occurrenceId: string; byPlatform: boolean },
): Promise<Map<string, number>> {
  const moving = new Map<string, number>();
  for (const paymentId of paymentIds) {
    const parts = await readSessionPay(tx, paymentId);
    const kept = await readKeptPay(tx, [paymentId]);
    if (parts.length + kept.length === 0) continue;
    const sessions = await sessionsPaidBy(tx, [
      ...new Set([...parts, ...kept].map((p) => p.name)),
    ]);
    const ofSession = ({ name }: { name: string }) =>
      sessions.get(name)?.occurrenceId === ruling.occurrenceId;
    const blamed = ruling.byPlatform ? [] : kept.filter(ofSession);
    if (blamed.length > 0) await refuseInFlight(tx, paymentId, blamed);
    let paise = blamed.reduce((sum, k) => sum + k.paise, 0);
    for (const part of parts.filter(ofSession)) {
      if (await moves(tx, part, ruling.byPlatform)) paise += part.paise;
    }
    if (paise > 0) moving.set(paymentId, paise);
  }
  return moving;
}

/** Refuses while the bank has not answered on a payout that carries any of these shares. */
async function refuseInFlight(
  tx: Tx,
  paymentId: string,
  kept: readonly KeptPay[],
): Promise<void> {
  const payment = await readPayment(tx, paymentId);
  for (const { shareId } of kept) {
    const expert = payment.earnings.find((e) => e.id === shareId)?.payoutId;
    const org = payment.organizationEarnings.find(
      (o) => o.id === shareId,
    )?.orgPayoutId;
    if (expert) await bankHas(tx, "EXPERT", expert);
    if (org) await bankHas(tx, "ORG", org);
  }
}

/**
 * The bank confirmed a payout already marked failed. A session's pay it had carried that a refund took before it failed
 * goes by the ruling that stands now; the completion settled the rest.
 */
export async function followConfirmedPayout(
  tx: Tx,
  payout: { payoutId: string } | { orgPayoutId: string },
): Promise<void> {
  const expertRail = "payoutId" in payout;
  const id = expertRail ? payout.payoutId : payout.orgPayoutId;
  const carried = expertRail
    ? await tx.expertEarnings.findMany({
        where: { OR: [{ payoutId: id }, { releasedFromPayoutId: id }] },
        distinct: ["paymentId"],
        select: { paymentId: true },
      })
    : await tx.organizationEarnings.findMany({
        where: { OR: [{ orgPayoutId: id }, { releasedFromPayoutId: id }] },
        distinct: ["paymentId"],
        select: { paymentId: true },
      });
  for (const { paymentId } of carried) {
    const parts = (await readSessionPay(tx, paymentId)).filter(
      (p) => p.payoutId === id,
    );
    if (parts.length === 0) continue;
    const sessions = await sessionsPaidBy(
      tx,
      parts.map((p) => p.name),
    );
    await moveParts(tx, parts, sessions);
  }
}
