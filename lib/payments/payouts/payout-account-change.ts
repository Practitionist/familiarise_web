/**
 * The bank-change guard on payout destinations: every submission of payout
 * details and every change of default waits out a cooling-off before a payout,
 * the payee is emailed a freeze link, and a freeze the payee placed carries over.
 */

import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import {
  prepareSecurityNoticeEmail,
  stageSecurityNoticeEmail,
  type SecurityEventEmailArgs,
} from "@/lib/email/senders/security";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import {
  IllegalTransitionError,
  transitionOrgPayoutAccount,
} from "@/lib/enterprise/transitions";
import { getAppUrl } from "@/lib/url";
import { EarningStatus, type Prisma } from "@prisma/client";
import { Refusal } from "@/lib/errors/refusal";
import { PAYOUT_ACCOUNT_COOLING_OFF_MS } from "./payout-requirements";
import {
  confirmedPanName,
  validationFields,
  type ValidationAnswer,
} from "./payout-account-name-check";

/** Earnings the payee is still owed: a new destination for them needs the cooling-off. */
const ACCRUED_EARNING_STATUSES: EarningStatus[] = [
  EarningStatus.PENDING,
  EarningStatus.PENDING_TRUST,
  EarningStatus.HELD,
  EarningStatus.READY,
];

interface DefaultSwitchStamp {
  payoutsAllowedFromAt?: Date;
  payoutsFrozenAt?: Date;
}

/**
 * Serialises every change of one expert's default payout account, and every name check, behind
 * the expert row, so two switches cannot both set a default; `payout_account_one_default` is the backstop.
 */
export async function lockExpertPayoutDefault(
  tx: Tx,
  expertProfileId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM "ExpertProfile" WHERE id = ${expertProfileId} FOR UPDATE`;
}

/** Code of the refusal to save payout details for an expert erased meanwhile. */
export const EXPERT_ERASED = "EXPERT_ERASED";

/**
 * The expert's user is not erased. Read under the payout lock: an erasure's own write to the
 * expert row waits for it, so a write that passes lands before the erasure's scrub.
 */
async function requireLiveExpert(tx: Tx, expertProfileId: string) {
  const live = await tx.expertProfile.count({
    where: { id: expertProfileId, user: { erasedAt: null } },
  });
  if (live === 0) throw expertErasedRefusal();
}

/** The refusal to save payout details, or make vendor objects, for an erased expert. */
export function expertErasedRefusal(): Refusal {
  return new Refusal({
    code: EXPERT_ERASED,
    httpStatus: 410,
    userMessage:
      "This account has been deleted, so no payout details were saved.",
  });
}

/**
 * Stamps for `accountId` becoming the expert's default, or for newly submitted details
 * (null). Only a payee's first account, added before any money accrued, skips cooling-off.
 */
export async function expertDefaultSwitchStamp(
  db: PrismaLike,
  expertProfileId: string,
  accountId: string | null,
  now: Date = new Date(),
): Promise<DefaultSwitchStamp> {
  const others = await db.payoutAccount.findMany({
    where: {
      expertProfileId,
      ...(accountId ? { id: { not: accountId } } : {}),
    },
    select: { payoutsFrozenAt: true },
  });
  const firstEver =
    others.length === 0 &&
    (await db.expertPayout.count({
      where: { expertProfileId },
    })) === 0 &&
    (await db.expertEarnings.count({
      where: {
        expertProfileId,
        status: { in: ACCRUED_EARNING_STATUSES },
      },
    })) === 0;
  const frozenAt = others.find((o) => o.payoutsFrozenAt)?.payoutsFrozenAt;
  return {
    ...(firstEver
      ? {}
      : {
          payoutsAllowedFromAt: new Date(
            now.getTime() + PAYOUT_ACCOUNT_COOLING_OFF_MS,
          ),
        }),
    ...(frozenAt ? { payoutsFrozenAt: frozenAt } : {}),
  };
}

interface ExpertAccountSubmission {
  expertProfileId: string;
  payeeUserId: string;
  details: Omit<
    Prisma.PayoutAccountUncheckedCreateInput,
    | "expertProfileId"
    | "isVerified"
    | "bankRegisteredName"
    | "nameCheck"
    | "nameMatchScore"
    | "pendingValidationId"
    | "pendingValidationAt"
    | "validationFailedAt"
    | "isDefault"
    | "payoutsAllowedFromAt"
    | "payoutsFrozenAt"
  > & { razorpayFundAccId: string };
  /** The bank's answer, or null when it has not answered. */
  validation: ValidationAnswer | null;
  /** With no answer yet, the validation (fav_…) whose answer the account waits for. */
  pendingValidationId?: string | null;
  /** True when the account also takes the default slot from an unverified default. */
  replacesUnverifiedDefault: boolean;
}

/**
 * Saves payout details an expert submitted and tells them. The RazorpayX fund account is
 * the account's identity: details it already holds update that row, which waits again.
 */
export async function saveExpertPayoutAccount(
  submission: ExpertAccountSubmission,
): Promise<string> {
  const { expertProfileId, details, validation } = submission;
  const validationId = details.fundAccountValidationId ?? null;
  const notice = await prepareAccountChangedNotice(
    [submission.payeeUserId],
    expertPayoutFreezeUrl(),
  );
  const { id, emails } = await prisma.$transaction(async (tx) => {
    await lockExpertPayoutDefault(tx, expertProfileId);
    await requireLiveExpert(tx, expertProfileId);
    const saved = await tx.payoutAccount.findUnique({
      where: { razorpayFundAccId: details.razorpayFundAccId, expertProfileId },
      select: { id: true, fundAccountValidationId: true },
    });
    // The other settle of this validation already saved it: not a new submission.
    if (saved && validationId && saved.fundAccountValidationId === validationId)
      return { id: saved.id, emails: [] };

    const stamp = await expertDefaultSwitchStamp(tx, expertProfileId, null);
    // Only the ₹1 the expert sends from the account proves they control it.
    const provenControl = Boolean(
      validationId ?? saved?.fundAccountValidationId,
    );
    const nameFields = validation
      ? validationFields(
          await confirmedPanName(tx, expertProfileId),
          validation,
          provenControl,
        )
      : validationWait(submission.pendingValidationId ?? null);
    const accounts = await tx.payoutAccount.findMany({
      where: { expertProfileId },
      select: { isDefault: true, isVerified: true },
    });
    const takesDefault = submission.replacesUnverifiedDefault
      ? !accounts.some((a) => a.isDefault && a.isVerified)
      : accounts.length === 0;
    if (takesDefault) {
      await tx.payoutAccount.updateMany({
        where: { expertProfileId, isDefault: true },
        data: { isDefault: false },
      });
    }
    const row = saved
      ? await tx.payoutAccount.update({
          where: { id: saved.id },
          data: {
            ...stamp,
            ...nameFields,
            ...(validationId ? { fundAccountValidationId: validationId } : {}),
            ...(takesDefault ? { isDefault: true } : {}),
          },
          select: { id: true },
        })
      : await tx.payoutAccount.create({
          data: {
            ...details,
            ...stamp,
            ...nameFields,
            expertProfileId,
            isDefault: takesDefault,
          },
          select: { id: true },
        });
    return { id: row.id, emails: await stageAccountChangedNotice(tx, notice) };
  });
  await sendAccountChangedNotice(emails);
  return id;
}

/** The fields of an account that waits on `validationId`, or, with null, on none and holds no answer. */
function validationWait(validationId: string | null) {
  return {
    pendingValidationId: validationId,
    pendingValidationAt: validationId === null ? null : new Date(),
    validationFailedAt: null,
  };
}

/** Writes the bank's answer for the accounts `where` names, scored under the expert's payout lock; never for an erased expert. */
export function recordAccountValidation(
  expertProfileId: string,
  where: Prisma.PayoutAccountWhereInput,
  answer: ValidationAnswer,
  extra: Prisma.PayoutAccountUpdateManyMutationInput = {},
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    await lockExpertPayoutDefault(tx, expertProfileId);
    const panName = await confirmedPanName(tx, expertProfileId);
    const live = {
      ...where,
      expertProfileId,
      expertProfile: { user: { erasedAt: null } },
    };
    // Each account by whether the ₹1 from it proved the expert controls it.
    const accounts = await tx.payoutAccount.findMany({
      where: live,
      select: { id: true, fundAccountValidationId: true },
    });
    let written = 0;
    for (const account of accounts) {
      const { count } = await tx.payoutAccount.updateMany({
        where: { ...live, id: account.id },
        data: {
          ...extra,
          ...validationFields(
            panName,
            answer,
            account.fundAccountValidationId !== null,
          ),
        },
      });
      written += count;
    }
    return written;
  });
}

/**
 * Starts a wait on `validationId` for the account `where` names, as it was read: no answer yet,
 * so only that validation's answer is written. Under the expert's payout lock; never for an erased expert.
 */
export function awaitAccountValidation(
  expertProfileId: string,
  where: Prisma.PayoutAccountWhereInput,
  validationId: string,
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    await lockExpertPayoutDefault(tx, expertProfileId);
    const { count } = await tx.payoutAccount.updateMany({
      where: {
        ...where,
        expertProfileId,
        expertProfile: { user: { erasedAt: null } },
      },
      data: {
        isVerified: false,
        nameCheck: null,
        nameMatchScore: null,
        bankRegisteredName: null,
        ...validationWait(validationId),
      },
    });
    return count;
  });
}

/**
 * Writes the bank's answer to the organisation account waiting on this very validation, with its audit row.
 * The one writer of an answer on this rail; 0 when no account waits on it, and never for a suspended one.
 */
export async function recordOrgAccountValidation(
  where: Prisma.OrganizationPayoutAccountWhereInput & {
    pendingValidationId: string;
  },
  valid: boolean,
  actorOrgMembershipId: string | null = null,
): Promise<number> {
  const waiting = { ...where, NOT: { status: "SUSPENDED" as const } };
  try {
    return await prisma.$transaction(async (tx) => {
      const account = await tx.organizationPayoutAccount.findFirst({
        where: waiting,
        select: {
          id: true,
          organizationId: true,
          accountNumberLast4: true,
          razorpayFundAccountId: true,
        },
      });
      if (!account) return 0;
      await transitionOrgPayoutAccount(tx, {
        where: { ...waiting, id: account.id },
        to: valid ? "VERIFIED" : "FAILED_VERIFICATION",
        data: {
          ...(valid ? { verifiedAt: new Date() } : {}),
          pendingValidationId: null,
          pendingValidationAt: null,
        },
        audit: {
          organizationId: account.organizationId,
          actorOrgMembershipId,
          category: "PAYOUT",
          action: AUDIT_ACTIONS.PAYOUT.PAYOUT_ACCOUNT_UPDATED,
          description: valid
            ? "Payout account verified via RazorpayX penny-drop"
            : "Payout account refused by the bank",
          details: {
            fundAccountId: account.razorpayFundAccountId,
            last4: account.accountNumberLast4,
          },
        },
      });
      return 1;
    });
  } catch (error) {
    // The wait ended between the read and the write: another answer or a newer save stands.
    if (error instanceof IllegalTransitionError) return 0;
    throw error;
  }
}

type ReadValidation = (validationId: string) => Promise<{
  accountStatus: "valid" | "invalid" | "unknown";
  registeredName: string | null;
}>;

/** What one read of an awaited validation did: wrote its answer, found none yet, found the wait over, or failed. */
export type AwaitedRead = "YES" | "NO" | "NOT_YET" | "NOT_WAITING" | "UNREAD";

/**
 * Reads the awaited validation once, just after the wait on it began or when an administrator asks: an
 * answer whose webhook was missed is written here as that webhook would have.
 */
async function applyAwaitedAnswer(
  readValidation: ReadValidation,
  validationId: string,
  write: (answer: ValidationAnswer) => Promise<number>,
): Promise<AwaitedRead> {
  try {
    const current = await readValidation(validationId);
    if (current.accountStatus === "unknown") return "NOT_YET";
    const valid = current.accountStatus === "valid";
    const written = await write({
      valid,
      registeredName: current.registeredName,
    });
    if (written === 0) return "NOT_WAITING";
    return valid ? "YES" : "NO";
  } catch (error) {
    // The webhook still answers a validation that is not done.
    console.error("[payout-account] awaited validation read failed:", error);
    return "UNREAD";
  }
}

export function applyAwaitedAnswerIfReady(
  readValidation: ReadValidation,
  expertProfileId: string,
  accountId: string,
  validationId: string,
): Promise<AwaitedRead> {
  return applyAwaitedAnswer(readValidation, validationId, (answer) =>
    recordAccountValidation(
      expertProfileId,
      { id: accountId, pendingValidationId: validationId },
      answer,
    ),
  );
}

export function applyAwaitedOrgAnswerIfReady(
  readValidation: ReadValidation,
  accountId: string,
  validationId: string,
): Promise<AwaitedRead> {
  return applyAwaitedAnswer(readValidation, validationId, ({ valid }) =>
    recordOrgAccountValidation(
      { id: accountId, pendingValidationId: validationId },
      valid,
    ),
  );
}

/** True when an org adding its first payout account already has money accruing. */
export async function orgHasAccruedEarnings(
  db: PrismaLike,
  organizationId: string,
): Promise<boolean> {
  const accrued = await db.organizationEarnings.count({
    where: { organizationId, status: { in: ACCRUED_EARNING_STATUSES } },
  });
  return accrued > 0;
}

/** The email link opens a confirm page; only its same-origin POST freezes. */
export function expertPayoutFreezeUrl(): string {
  return `${getAppUrl()}/dashboard/payouts/freeze`;
}

export function orgPayoutFreezeUrl(organizationId: string): string {
  return `${getAppUrl()}/dashboard/payouts/freeze?org=${encodeURIComponent(organizationId)}`;
}

type AccountChangedNotice = {
  args: SecurityEventEmailArgs;
  pre: PreparedSpecEmails;
}[];

/** The one change notice per payee recipient, rendered before the transaction that changes the account. */
export async function prepareAccountChangedNotice(
  userIds: string[],
  freezeUrl: string,
): Promise<AccountChangedNotice> {
  const occurredAt = new Date();
  const notice: AccountChangedNotice = [];
  for (const userId of userIds) {
    const args: SecurityEventEmailArgs = {
      userId,
      event: { kind: "payout-account-changed", freezeUrl },
      occurredAt,
    };
    notice.push({ args, pre: await prepareSecurityNoticeEmail(args) });
  }
  return notice;
}

/** Stages the notice with the change; a notice that failed to render leaves its trace row and never stops the change. */
export async function stageAccountChangedNotice(
  tx: Tx,
  notice: AccountChangedNotice,
): Promise<StagedRecipientEmail[]> {
  const staged: StagedRecipientEmail[] = [];
  for (const { args, pre } of notice) {
    staged.push(...(await stageSecurityNoticeEmail(tx, args, pre)));
  }
  return staged;
}

/** Attempts the staged notice once the change has committed. */
export function sendAccountChangedNotice(
  list: StagedRecipientEmail[],
): Promise<void> {
  return flushNotificationsAfter(
    {
      emails: [
        { list, emailType: "SECURITY_EVENT", budgetMs: EMAIL_BUDGET_MS.AUTH },
      ],
    },
    "payout-account-changed",
  );
}
