/** Moves the account of somebody who left an organisation off its address: docs/authentication/leaving-a-company-address.md. */
import { createHmac, randomInt } from "node:crypto";
import {
  storedVerificationIdentifier,
  verificationsOf,
} from "@/lib/auth/verification-rows";
import { movesOf, recordOf } from "@/lib/auth/company-address-record";
import {
  lockAccount,
  moveAccount,
  type LockedAccount,
  type Moved,
} from "@/lib/auth/email-change";
import { deriveAuthKey, safeEquals } from "@/lib/auth/link-signing";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { OPEN_ERASURE_WHERE } from "@/lib/backoffice/queue-predicates";
import {
  stageCompanyAddressCodeTx,
  type StagedNotice,
} from "@/lib/compliance/erasure/notices";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import { prepareEmailReplacedNotice } from "@/lib/email/senders/security";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import prisma, { type Tx } from "@/lib/prisma";
import { emailDomain } from "@/lib/sso/domains";
import { isId } from "@/schemas/common/id";

const CODE_TTL_MS = 30 * 60_000;
const MAX_TRIES = 5;

const identifierOf = (userId: string) =>
  storedVerificationIdentifier(`company-address-${userId}`);

function keyedHash(purpose: string, text: string): string {
  const key = deriveAuthKey(`familiarise/${purpose}/v1`);
  if (!key) throw new Error("BETTER_AUTH_SECRET is not set");
  return createHmac("sha256", key).update(text).digest("hex");
}

const oldAddressHash = (email: string) =>
  keyedHash("moved-from-address", email);

interface Allowed {
  kind: "away" | "back";
  organizationId: string;
  /** What allows the move, and changes when that does; the code is bound to it. */
  basis: string;
}

/** The customer account, its row locked so a sign-in, change of email or erasure waits. */
async function lockCustomer(tx: Tx, userId: string): Promise<LockedAccount> {
  const account = isId(userId) ? await lockAccount(tx, userId) : null;
  if (!account) throw new OpsRefusal("USER_NOT_FOUND", "No such person.", 404);
  if (isBackofficeRole(account.role)) {
    throw new OpsRefusal(
      "STAFF_ACCOUNT",
      "A colleague's account is handled on the Team page.",
      403,
    );
  }
  return account;
}

const claimOf = (tx: Tx, email: string) =>
  tx.orgDomainClaim.findFirst({
    where: { domain: emailDomain(email) ?? "", verifiedAt: { not: null } },
    select: { organizationId: true },
  });

/**
 * Away from an organisation's proven domain to an address no organisation has proven, or back to
 * exactly the address the last such move left. Both only once the membership there has ended.
 */
async function assertMovable(
  tx: Tx,
  account: LockedAccount,
  to: string,
): Promise<Allowed> {
  if (account.email === to) {
    throw new OpsRefusal(
      "EMAIL_UNCHANGED",
      "That is already the email of this account.",
      400,
    );
  }
  const erasure = await tx.erasureRequest.findFirst({
    where: { userId: account.id, ...OPEN_ERASURE_WHERE },
    select: { id: true },
  });
  if (erasure) {
    throw new OpsRefusal(
      "ERASURE_ALREADY_OPEN",
      "This person has an open erasure request. Settle it first.",
    );
  }
  const holder = await tx.user.findUnique({
    where: { email: to },
    select: { emailVerified: true },
  });
  if (holder?.emailVerified) {
    throw new OpsRefusal("EMAIL_TAKEN", "Another account uses that address.");
  }

  const [last] = await movesOf(tx, account.id);
  const move = recordOf(last?.after ?? null);
  if (
    move.kind === "away" &&
    typeof move.organizationId === "string" &&
    move.oldAddressHash === oldAddressHash(to)
  ) {
    const { organizationId } = move;
    const ended = await endedMembership(tx, account.id, organizationId);
    return {
      kind: "back",
      organizationId,
      basis: `back:${last.id}:${ended}`,
    };
  }

  const claim = await claimOf(tx, account.email);
  if (!claim) {
    throw new OpsRefusal(
      "NOT_A_COMPANY_ADDRESS",
      "This account is not on an organisation's address, so its person changes the email in Settings.",
    );
  }
  if (await claimOf(tx, to)) {
    throw new OpsRefusal(
      "NEW_ADDRESS_IS_COMPANY",
      "The new address belongs to an organisation too. Ask for a personal one.",
    );
  }
  const { organizationId } = claim;
  return {
    kind: "away",
    organizationId,
    basis: await endedMembership(tx, account.id, organizationId),
  };
}

/** Refuses unless the membership has ended; the answer changes when it comes back or ends again. */
async function endedMembership(
  tx: Tx,
  userId: string,
  organizationId: string,
): Promise<string> {
  const membership = await tx.orgMembership.findUnique({
    where: { userId_organizationId: { userId, organizationId } },
    select: { id: true, status: true, updatedAt: true },
  });
  if (membership?.status !== "REMOVED") {
    throw new OpsRefusal(
      "MEMBERSHIP_NOT_ENDED",
      membership
        ? "This person still belongs to the organisation. It has to remove them first."
        : "This person was never a member of the organisation that owns this address.",
    );
  }
  return `${membership.id}:${membership.updatedAt.toISOString()}`;
}

const codeHash = (
  account: LockedAccount,
  to: string,
  basis: string,
  code: string,
) =>
  keyedHash(
    "company-address-code",
    [account.id, account.email, to, basis, code].join("|"),
  );

/** Mails a code to the new address, which the person reads back on the call. It replaces an earlier one. */
export async function sendMoveCode(
  tx: Tx,
  userId: string,
  to: string,
): Promise<{ kind: Allowed["kind"]; notice: StagedNotice }> {
  const account = await lockCustomer(tx, userId);
  const { kind, basis } = await assertMovable(tx, account, to);
  const code = String(randomInt(1_000_000)).padStart(6, "0");
  const identifier = identifierOf(userId);
  await tx.verification.deleteMany({ where: { identifier } });
  await tx.verification.create({
    data: {
      identifier,
      // Starts with the user id, so an erasure finds it.
      value: `${userId}:0:${codeHash(account, to, basis, code)}`,
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    },
  });
  return {
    kind,
    notice: await stageCompanyAddressCodeTx(tx, { userId, to }, code),
  };
}

const wrongCode = () =>
  new OpsRefusal(
    "MOVE_CODE_WRONG",
    "That code is wrong or no longer works. Check it with the person, or send a new one.",
    400,
  );

/** The live code's row when `code` is right for the account, address and membership as they are now. */
async function findCode(
  tx: Tx,
  account: LockedAccount,
  { to, basis, code }: { to: string; basis: string; code: string },
) {
  const sent = await tx.verification.findFirst({
    where: {
      identifier: identifierOf(account.id),
      expiresAt: { gt: new Date() },
    },
  });
  if (!sent) return { sent: null, right: false };
  const [, tries, hash] = sent.value.split(":");
  const right =
    Number(tries) < MAX_TRIES &&
    safeEquals(hash, () => codeHash(account, to, basis, code));
  return { sent, right };
}

/** Refuses a wrong code. It commits on its own, so the try counts although the door is refused. */
export async function assertMoveCode(
  userId: string,
  to: string,
  code: string,
): Promise<void> {
  const right = await prisma.$transaction(async (tx) => {
    const account = await lockCustomer(tx, userId);
    const { basis } = await assertMovable(tx, account, to);
    const found = await findCode(tx, account, { to, basis, code });
    if (found.sent && !found.right) {
      const [, tries, hash] = found.sent.value.split(":");
      await tx.verification.update({
        where: { id: found.sent.id },
        data: { value: `${userId}:${Number(tries) + 1}:${hash}` },
      });
    }
    return found.right;
  });
  if (!right) throw wrongCode();
}

/**
 * Spends the code and moves the account. Every way in and every older link goes, because whoever
 * holds the address it leaves may know or control them; that address gets no way to undo the move.
 */
export async function moveCompanyAddress(
  tx: Tx,
  { userId, to, code }: { userId: string; to: string; code: string },
): Promise<
  Moved & {
    kind: Allowed["kind"];
    organizationId: string;
    oldAddressHash: string;
  }
> {
  const account = await lockCustomer(tx, userId);
  const { kind, organizationId, basis } = await assertMovable(tx, account, to);
  if (!(await findCode(tx, account, { to, basis, code })).right) {
    throw wrongCode();
  }
  await tx.verification.deleteMany({ where: verificationsOf(userId) });
  await tx.account.deleteMany({ where: { userId } });
  await tx.passkey.deleteMany({ where: { userId } });
  const replaced = await prepareEmailReplacedNotice(account, {
    kind: "by-support",
    occurredAt: new Date(),
  });
  const moved = await moveAccount(tx, account, to, replaced, {
    kind: "email-moved-by-support",
  }).catch((error: unknown) => {
    if (isUniqueViolationOn(error, "email")) {
      throw new OpsRefusal("EMAIL_TAKEN", "Another account uses that address.");
    }
    throw error;
  });
  const membership = await tx.orgMembership.findUnique({
    where: { userId_organizationId: { userId, organizationId } },
    select: { id: true },
  });
  await tx.orgAuditLog.create({
    data: {
      organizationId,
      category: "SETTINGS",
      action: AUDIT_ACTIONS.SETTINGS.MEMBER_ADDRESS_MOVED,
      targetOrgMembershipId: membership?.id ?? null,
      description:
        kind === "away"
          ? "Familiarise support moved a former member's account off the organisation's address"
          : "Familiarise support moved a former member's account back to the organisation's address",
      details: { kind },
    },
  });
  return {
    ...moved,
    kind,
    organizationId,
    oldAddressHash: oldAddressHash(account.email),
  };
}
