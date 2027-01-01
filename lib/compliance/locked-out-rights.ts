/** Privacy requests staff open for a person who cannot sign in: docs/compliance/08-requests-from-locked-out-people.md. */
import { createHmac, randomBytes, randomInt } from "node:crypto";
import { storedVerificationIdentifier } from "@/lib/auth/verification-rows";
import { deriveAuthKey, safeEquals } from "@/lib/auth/link-signing";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import {
  assertUsableFacts,
  canNameFacts,
  usableFactsOf,
} from "@/lib/backoffice/identity-check";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { OPEN_ERASURE_WHERE } from "@/lib/backoffice/queue-predicates";
import {
  ERASURE_WAIT_MS,
  holderMailOf,
} from "@/lib/compliance/erasure/second-check";
import { withdrawErasureTx } from "@/lib/compliance/erasure/keep-account";
import {
  clearOpeningNoticeTx,
  stageExportLinkTx,
  stageIdentityCodeTx,
  stageStaffOpenedNoticeTx,
  type StagedNotice,
} from "@/lib/compliance/erasure/notices";
import type { IdentityFact } from "@/lib/compliance/privacy-link";
import prisma, { type Tx } from "@/lib/prisma";
import { getAppUrl } from "@/lib/url";
import { isId } from "@/schemas/common/id";

const CODE_TTL_MS = 30 * 60_000;
const MAX_TRIES = 5;
const EXPORT_LINK_TTL_MS = 72 * 3_600_000;
/** The link that keeps an account works while its request is pending; a mail sent once more brings a new one. */
const KEEP_LINK_TTL_MS = 90 * 24 * 3_600_000;
/** Our own send takes this long at most; a second click within it must not mail twice. */
const SENDING_MS = 5 * 60_000;

// Values start with `<user id>:`, so an erasure's `verificationsOf` finds them.
const codeIdentifier = (userId: string) =>
  storedVerificationIdentifier(`erasure-code-${userId}`);
const keepIdentifier = (token: string) =>
  storedVerificationIdentifier(`erasure-keep-${token}`);
const exportIdentifier = (token: string) =>
  storedVerificationIdentifier(`privacy-export-${token}`);

/** The token goes in the fragment, which no server or proxy on the way ever sees or logs. */
const linkTo = (page: "keep-account" | "data-export", token: string) =>
  `${getAppUrl()}/auth/${page}#token=${token}`;

const fromNow = (ms: number) => new Date(Date.now() + ms);

function codeHash(userId: string, email: string, code: string): string {
  const key = deriveAuthKey("familiarise/erasure-code/v1");
  if (!key) throw new Error("BETTER_AUTH_SECRET is not set");
  return createHmac("sha256", key)
    .update(`${userId}|${email}|${code}`)
    .digest("hex");
}

/** The customer account, its row locked so an erasure or a change of email waits. */
async function lockCustomer(tx: Tx, userId: string) {
  if (!isId(userId)) {
    throw new OpsRefusal("USER_NOT_FOUND", "No such person.", 404);
  }
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
  const user = await tx.user.findFirst({
    where: { id: userId, erasedAt: null },
    select: { id: true, email: true, role: true },
  });
  if (!user) throw new OpsRefusal("USER_NOT_FOUND", "No such person.", 404);
  if (isBackofficeRole(user.role)) {
    throw new OpsRefusal(
      "STAFF_ACCOUNT",
      "A colleague's account is handled on the Team page.",
      403,
    );
  }
  return user;
}

/** Mails a code to the account's own address, which the person reads back to staff. It replaces an earlier one. */
export async function sendIdentityCode(
  tx: Tx,
  userId: string,
): Promise<StagedNotice> {
  const user = await lockCustomer(tx, userId);
  const code = String(randomInt(1_000_000)).padStart(6, "0");
  const identifier = codeIdentifier(userId);
  await tx.verification.deleteMany({ where: { identifier } });
  await tx.verification.create({
    data: {
      identifier,
      value: `${userId}:0:${codeHash(userId, user.email, code)}`,
      expiresAt: fromNow(CODE_TTL_MS),
    },
  });
  return stageIdentityCodeTx(tx, { userId, email: user.email }, code);
}

/**
 * Spends the code, or refuses. It commits on its own, so a wrong try counts although the door that
 * asked is refused.
 */
export async function takeIdentityCode(
  userId: string,
  code: string,
): Promise<void> {
  const right = await prisma.$transaction(async (tx) => {
    const user = await lockCustomer(tx, userId);
    const sent = await tx.verification.findFirst({
      where: {
        identifier: codeIdentifier(userId),
        expiresAt: { gt: new Date() },
      },
    });
    if (!sent) return false;
    const [, tries, hash] = sent.value.split(":");
    if (Number(tries) >= MAX_TRIES) return false;
    if (safeEquals(hash, () => codeHash(userId, user.email, code))) {
      await tx.verification.delete({ where: { id: sent.id } });
      return true;
    }
    await tx.verification.update({
      where: { id: sent.id },
      data: { value: `${userId}:${Number(tries) + 1}:${hash}` },
    });
    return false;
  });
  if (!right) {
    throw new OpsRefusal(
      "IDENTITY_CODE_WRONG",
      "That code is wrong or no longer works. Check it with the person, or send a new one.",
      400,
    );
  }
}

/** The link in a request's mail that stops it without a sign-in, until `expiresAt`. */
export async function createKeepLinkTx(
  tx: Tx,
  input: { userId: string; requestId: string; expiresAt: Date },
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await tx.verification.create({
    data: {
      identifier: keepIdentifier(token),
      value: `${input.userId}:${input.requestId}`,
      expiresAt: input.expiresAt,
    },
  });
  return linkTo("keep-account", token);
}

/** How the admin knows who is asking: the emailed code, facts and a call, or a call alone. */
export type ErasureIdentity =
  | { by: "code" }
  | { by: "facts"; facts: readonly IdentityFact[] }
  | { by: "call" };

/** Refuses an identity check that the account, as it stands, doesn't allow. */
async function assertIdentity(
  tx: Tx,
  user: { id: string; email: string },
  identity: ErasureIdentity,
): Promise<void> {
  if (identity.by === "facts") {
    await assertUsableFacts(
      tx,
      user,
      identity.facts,
      "Use the code sent to the account's email, or a video call alone; a second staff member then has to agree.",
    );
  }
  if (identity.by === "call" && canNameFacts(await usableFactsOf(tx, user))) {
    throw new OpsRefusal(
      "ERASURE_FACTS_AVAILABLE",
      "The account holds bookings or payments the person could name, so a call alone does not open this request. If they get them wrong, we can't help them here.",
    );
  }
}

/**
 * Opens an erasure request that no admin can process for 7 days, and tells the account's address.
 * After a call alone a second staff member has to agree as well.
 */
export async function openErasureForPerson(
  tx: Tx,
  {
    userId,
    openedById,
    identity,
  }: { userId: string; openedById: string; identity: ErasureIdentity },
): Promise<{ id: string; processAfter: Date; notice: StagedNotice }> {
  const user = await lockCustomer(tx, userId);
  const open = await tx.erasureRequest.findFirst({
    where: { userId, ...OPEN_ERASURE_WHERE },
    select: { id: true },
  });
  if (open) {
    throw new OpsRefusal(
      "ERASURE_ALREADY_OPEN",
      "This person already has an open erasure request.",
    );
  }
  await assertIdentity(tx, user, identity);
  const processAfter = fromNow(ERASURE_WAIT_MS);
  const { id } = await tx.erasureRequest.create({
    data: {
      userId,
      openedById,
      processAfter,
      needsSecondCheck: identity.by === "call",
      reason: "Asked for through support",
    },
    select: { id: true },
  });
  return { id, processAfter, notice: await warnHolderTx(tx, user, id) };
}

/** The mail that tells the holder about the request, with a link that stops it. */
async function warnHolderTx(
  tx: Tx,
  user: { id: string; email: string },
  requestId: string,
): Promise<StagedNotice> {
  const keepUrl = await createKeepLinkTx(tx, {
    userId: user.id,
    requestId,
    expiresAt: fromNow(KEEP_LINK_TTL_MS),
  });
  return stageStaffOpenedNoticeTx(
    tx,
    { id: requestId, userId: user.id, email: user.email },
    { processAfter: fromNow(ERASURE_WAIT_MS), keepUrl },
  );
}

/** Mails the holder once more about a request whose mail never left us; the 7 days start again. */
export async function warnHolderAgain(
  tx: Tx,
  { userId, requestId }: { userId: string; requestId: string },
): Promise<{ processAfter: Date; notice: StagedNotice }> {
  const user = await lockCustomer(tx, userId);
  const request = await tx.erasureRequest.findFirst({
    where: {
      id: requestId,
      userId,
      status: "PENDING",
      processAfter: { not: null },
      openedByCleanUp: false,
    },
    select: { processAfter: true },
  });
  if (!request?.processAfter) {
    throw new OpsRefusal(
      "NOT_FOUND",
      "This request is no longer waiting.",
      404,
    );
  }
  const mailedAt = request.processAfter.getTime() - ERASURE_WAIT_MS;
  const { mail, queued } = await holderMailOf(tx, requestId);
  const sending = queued && Date.now() - mailedAt < SENDING_MS;
  if (mail !== "unsent" || sending) {
    throw new OpsRefusal(
      "ERASURE_ALREADY_WARNED",
      mail === "unreachable"
        ? "Our email came back, so sending it again won't help. A second staff member has to agree instead."
        : "We have sent this email, or are sending it now. Look again in a few minutes.",
    );
  }
  await clearOpeningNoticeTx(tx, requestId);
  const processAfter = fromNow(ERASURE_WAIT_MS);
  await tx.erasureRequest.updateMany({
    where: { id: requestId, status: "PENDING" },
    data: { processAfter },
  });
  return { processAfter, notice: await warnHolderTx(tx, user, requestId) };
}

/** Moves the end of a request's wait, and the link that stops it, to `processAfter`. */
export async function moveErasureWaitTx(
  tx: Tx,
  request: { id: string; userId: string },
  processAfter: Date,
): Promise<void> {
  await tx.erasureRequest.updateMany({
    where: { id: request.id, status: "PENDING" },
    data: { processAfter },
  });
  await tx.verification.updateMany({
    where: { value: `${request.userId}:${request.id}` },
    data: { expiresAt: processAfter },
  });
}

/** Stops the request the mailed link belongs to, without a sign-in; null when it can no longer be stopped. */
export async function keepAccountByLink(
  token: string,
): Promise<StagedNotice | null> {
  return prisma
    .$transaction(async (tx) => {
      const [link] = await tx.verification.findMany({
        where: { identifier: keepIdentifier(token) },
      });
      if (!link) return null;
      const [userId, requestId] = link.value.split(":");
      const kept = await withdrawErasureTx(tx, userId, requestId);
      const { count } = await tx.verification.deleteMany({
        where: { id: link.id, expiresAt: { gt: new Date() } },
      });
      // Rolls the withdrawal back with it: the link is over, or another press used it.
      if (kept && count !== 1) throw new LinkOverError();
      return kept?.notice ?? null;
    })
    .catch((error: unknown) => {
      if (error instanceof LinkOverError) return null;
      throw error;
    });
}

class LinkOverError extends Error {}

/** Mails a single-use link to the person's data, only ever to the account's own address. */
export async function sendExportLink(
  tx: Tx,
  userId: string,
): Promise<StagedNotice> {
  const user = await lockCustomer(tx, userId);
  const token = randomBytes(32).toString("base64url");
  await tx.verification.create({
    data: {
      identifier: exportIdentifier(token),
      value: `${userId}:${user.email}`,
      expiresAt: fromNow(EXPORT_LINK_TTL_MS),
    },
  });
  return stageExportLinkTx(
    tx,
    { userId, email: user.email },
    linkTo("data-export", token),
  );
}

/** The account a link opens, and spends the link; null when it is used, expired, or its account is gone or has another address. */
export async function takeExportLink(token: string): Promise<string | null> {
  const [link] = await prisma.verification.findMany({
    where: { identifier: exportIdentifier(token) },
  });
  if (!link) return null;
  const { count } = await prisma.verification.deleteMany({
    where: { id: link.id, expiresAt: { gt: new Date() } },
  });
  if (count !== 1) return null;
  const [userId] = link.value.split(":");
  const user = await prisma.user.findFirst({
    // Only while the account still has the address the link was mailed to.
    where: {
      id: userId,
      email: link.value.slice(`${userId}:`.length),
      erasedAt: null,
    },
    select: { id: true },
  });
  return user?.id ?? null;
}
