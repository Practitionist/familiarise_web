/** Moves the account of somebody who left an organisation off its address: docs/authentication/leaving-a-company-address.md. */
import { createHmac, randomInt } from "node:crypto";
import { verificationsOf } from "@/lib/auth/verification-rows";
import {
  askForMoveTx,
  clearMoveRequestTx,
  moveCodeIdentifier,
  moveRequestOf,
  justAsked,
  type MoveRequest,
} from "@/lib/auth/company-address-wait";
import {
  companyOf,
  moveObjectedAt,
  movesOf,
  recordOf,
  type MoveKind,
} from "@/lib/auth/company-address-record";
import {
  lockAccount,
  moveAccount,
  type LockedAccount,
  type Moved,
} from "@/lib/auth/email-change";
import { deriveAuthKey, safeEquals } from "@/lib/auth/link-signing";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { assertUsableFacts } from "@/lib/backoffice/identity-check";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { OPEN_ERASURE_WHERE } from "@/lib/backoffice/queue-predicates";
import {
  stageCompanyAddressCodeTx,
  type StagedNotice,
} from "@/lib/compliance/erasure/notices";
import type { IdentityFact } from "@/lib/compliance/privacy-link";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import { prepareEmailReplacedNotice } from "@/lib/email/senders/security";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import prisma, { type Tx } from "@/lib/prisma";
import { formatOperatorInstant } from "@/lib/time/operator-zone";
import { isId } from "@/schemas/common/id";

const CODE_TTL_MS = 30 * 60_000;
const MAX_TRIES = 5;
const NOTHING_TO_CARRY =
  "There is nothing of their own to carry over, so they start a new account.";

function keyedHash(purpose: string, text: string): string {
  const key = deriveAuthKey(`familiarise/${purpose}/v1`);
  if (!key) throw new Error("BETTER_AUTH_SECRET is not set");
  return createHmac("sha256", key).update(text).digest("hex");
}

const oldAddressHash = (email: string) =>
  keyedHash("moved-from-address", email);

interface Allowed {
  kind: MoveKind;
  organizationId: string;
  /** For the way back to the company's address, which a move onward leaves open. */
  oldAddressHash: string;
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

const taken = (back: boolean) =>
  new OpsRefusal(
    "EMAIL_TAKEN",
    back
      ? "A newer account uses that address. It has to be erased before this one can move back."
      : "Another account uses that address.",
  );

/**
 * Away from an organisation's proven domain to an address no organisation has proven. After that,
 * back to exactly that address, or on to another personal one when the first was the wrong
 * person's. All three only while the membership there has ended. An organisation the person never
 * belonged to has no say over an account that already moved, even when it proves that domain.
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
  if (await moveObjectedAt(tx, account.id)) {
    throw new OpsRefusal(
      "MOVE_OBJECTED",
      "Somebody with access to this account's mailbox stopped an earlier move. Two people claim the account, so no further move goes through here. Take it to the owner.",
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
  const [last] = await movesOf(tx, account.id);
  const move = recordOf(last?.after ?? null);
  const moved =
    (move.kind === "away" || move.kind === "onward") &&
    typeof move.organizationId === "string" &&
    typeof move.oldAddressHash === "string"
      ? {
          id: last.id,
          organizationId: move.organizationId,
          oldAddressHash: move.oldAddressHash,
        }
      : null;
  const back = moved?.oldAddressHash === oldAddressHash(to);

  const holder = await tx.user.findUnique({
    where: { email: to },
    select: { emailVerified: true },
  });
  if (holder?.emailVerified) throw taken(back);
  if (moved && back) {
    const { id, organizationId } = moved;
    const ended = await endedMembership(tx, account.id, organizationId);
    return {
      kind: "back",
      organizationId,
      oldAddressHash: oldAddressHash(account.email),
      basis: `back:${id}:${ended}`,
    };
  }

  let claim = await companyOf(tx, account.email);
  if (claim && moved) {
    const member = await tx.orgMembership.count({
      where: { userId: account.id, organizationId: claim.organizationId },
    });
    if (member === 0) claim = null;
  }
  const from = claim ?? moved;
  if (!from) {
    throw new OpsRefusal(
      "NOT_A_COMPANY_ADDRESS",
      "This account is not on an organisation's address, so its person changes the email in Settings.",
    );
  }
  if (await companyOf(tx, to)) {
    throw new OpsRefusal(
      "NEW_ADDRESS_IS_COMPANY",
      "The new address belongs to an organisation too. Ask for a personal one.",
    );
  }
  const { organizationId } = from;
  const ended = await endedMembership(tx, account.id, organizationId);
  return claim || !moved
    ? {
        kind: "away",
        organizationId,
        oldAddressHash: oldAddressHash(account.email),
        basis: ended,
      }
    : {
        kind: "onward",
        organizationId,
        oldAddressHash: moved.oldAddressHash,
        basis: `onward:${moved.id}:${ended}`,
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

/** Hashes of what a waiting move depends on: the account as it is and the move's basis, and its address. */
const requestKeys = (account: LockedAccount, to: string, basis: string) => ({
  // Without the kind, so a move back and a move onward are the same request with another address.
  basis: keyedHash(
    "company-address-wait",
    [account.id, account.email, basis.slice(basis.indexOf(":"))].join("|"),
  ),
  target: keyedHash("company-address-target", `${account.id}|${to}`),
});

/** Refuses a move whose 7 days are not over, or whose holder we could not reach. */
function assertWaited({ wait }: MoveRequest): void {
  if (wait.state === "ready") return;
  if (wait.state === "unreachable") {
    throw new OpsRefusal(
      "MOVE_HOLDER_UNREACHABLE",
      "Our mail to the account's current address came back, so its holder can't know about the move. Take it to the owner.",
    );
  }
  throw new OpsRefusal(
    "MOVE_WAITING",
    wait.state === "waiting"
      ? `The account already moved once, so it can move again only after ${formatOperatorInstant(wait.readyAt)}. Until then the holder of its current address can stop it.`
      : "Our mail to the account's current address has not left us yet. Ask for the move again to send it once more; the 7 days start then.",
  );
}

/** The request for this move as the account stands now; null when it has to be asked for. */
async function openRequest(
  tx: Tx,
  account: LockedAccount,
  to: string,
  basis: string,
  replace = false,
): Promise<MoveRequest | null> {
  const request = await moveRequestOf(tx, account.id);
  const keys = requestKeys(account, to, basis);
  if (request?.basis !== keys.basis) return null;
  if (request.target === keys.target) return request;
  if (replace) return null;
  throw new OpsRefusal(
    "MOVE_OTHER_ADDRESS",
    `A move to ${request.to} is already open. Check the address, or choose to replace that request.`,
  );
}

/**
 * Mails a code to the new address, which the person reads back on the call. It replaces an earlier
 * one. An account that already moved once waits first: the company it left still has our old mail,
 * so somebody there could pass the checks. Then `readyAt` is set and its current address is told.
 */
export async function sendMoveCode(
  tx: Tx,
  userId: string,
  to: string,
  facts: readonly IdentityFact[],
  replaceRequest = false,
): Promise<{ kind: MoveKind; readyAt: Date | null; notice: StagedNotice }> {
  const account = await lockCustomer(tx, userId);
  const { kind, basis } = await assertMovable(tx, account, to);
  await assertUsableFacts(tx, account, facts, NOTHING_TO_CARRY);
  if (kind !== "away") {
    const request = await openRequest(tx, account, to, basis, replaceRequest);
    if (request?.wait.state === "unsent" && justAsked(request)) {
      throw new OpsRefusal(
        "MOVE_WAITING",
        "We are sending the mail to the current address now. Look again in a few minutes.",
      );
    }
    if (!request || request.wait.state === "unsent") {
      const keys = requestKeys(account, to, basis);
      return { kind, ...(await askForMoveTx(tx, account, { to, ...keys })) };
    }
    assertWaited(request);
  }
  const code = String(randomInt(1_000_000)).padStart(6, "0");
  const identifier = moveCodeIdentifier(userId);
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
    readyAt: null,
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
      identifier: moveCodeIdentifier(account.id),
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
 * Spends the code and moves the account. Every way in and every older link into it goes, because whoever
 * holds the address it leaves may know or control them; that address gets no way to undo the move.
 */
export async function moveCompanyAddress(
  tx: Tx,
  {
    userId,
    to,
    code,
    facts,
  }: {
    userId: string;
    to: string;
    code: string;
    facts: readonly IdentityFact[];
  },
): Promise<Moved & Omit<Allowed, "basis">> {
  const account = await lockCustomer(tx, userId);
  const { basis, ...allowed } = await assertMovable(tx, account, to);
  const { kind, organizationId } = allowed;
  await assertUsableFacts(tx, account, facts, NOTHING_TO_CARRY);
  if (!(await findCode(tx, account, { to, basis, code })).right) {
    throw wrongCode();
  }
  if (kind !== "away") {
    const request = await openRequest(tx, account, to, basis);
    if (!request) throw wrongCode();
    assertWaited(request);
  }
  await clearMoveRequestTx(tx, account);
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
      throw taken(kind === "back");
    }
    throw error;
  });
  // A move between two personal addresses is not the organisation's business.
  if (kind !== "onward") {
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
  }
  return { ...moved, ...allowed };
}
