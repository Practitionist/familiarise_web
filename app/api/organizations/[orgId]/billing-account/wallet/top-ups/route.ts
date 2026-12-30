/**
 * GET  /api/organizations/[orgId]/billing-account/wallet/top-ups
 * POST /api/organizations/[orgId]/billing-account/wallet/top-ups
 *
 * POST mints two correlated ids:
 *   1. `topUpId` (`we_<hex>` or the client's uuid) — the top-up's
 *      `clientIdempotencyKey @unique`, the URL parameter for
 *      `GET /top-ups/{topUpId}` polling.
 *   2. `razorpayOrderId` (`order_<…>`) — the gateway order, stamped on the
 *      row as `gatewayOrderId @unique`; a capture finds its top-up by it.
 *
 * Idempotency: the unique key stops two POSTs minting two rows for one
 * client token. Only the request holding `orderMintClaimId` may stamp
 * `gatewayOrderId`, so one key ends with one order on the row.
 *
 * When RAZORPAY_KEY_ID/SECRET are missing (preview / CI / dev without
 * gateway), the route returns 503 so the client can surface a
 * "payment gateway not configured" message instead of pretending
 * money was charged.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { initiateTopUp } from "@/lib/api/organizations/wallet";
import { holdFundingSource } from "@/lib/enterprise/funding-switch";
import { Prisma } from "@prisma/client";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { orderTimeoutAnswer } from "@/lib/payments/core/order-timeout-answer";
import { createRazorpayOrder } from "@/lib/payments/core/razorpay";
import { PaymentError } from "@/lib/payments/core/types";
import { refusalJson } from "@/lib/errors/refusal-json";
import {
  SETTLEMENT_CURRENCY,
  withSettlementCurrency,
} from "@/lib/payments/settlement-currency";
import {
  assertOrgBillingAvailable,
  currentGstRegime,
} from "@/lib/payments/tax/gst-regime";

const TopUpBodySchema = z.object({
  // Minimum top-up of ₹100 (10000 paise) so gateway fees don't dwarf
  // the credit. No hard maximum — enterprise orgs routinely top up
  // in lakhs; we rely on the admin-role gate to authorize.
  amountPaise: z.coerce.number().int().min(10_000),
  // Optional idempotency key from the client. If supplied, reuse a
  // pending WalletEntry instead of minting a new Razorpay order on
  // a double-click. A UUID, because the key is globally unique: a guessable
  // key could be pre-claimed by another org.
  clientIdempotencyKey: z.string().uuid().optional(),
});

/** A mint claim older than this with no gateway order belongs to a dead request. */
const MINT_CLAIM_STALE_MS = 2 * 60 * 1000;

const TOP_UP_REUSE_SELECT = {
  id: true,
  clientIdempotencyKey: true,
  gatewayOrderId: true,
  orderMintClaimId: true,
  amountPaise: true,
  status: true,
  billingAccount: { select: { ownerOrgId: true } },
} satisfies Prisma.WalletTopUpSelect;

const notOnWallet = () =>
  NextResponse.json(
    {
      error:
        "This organisation doesn’t pay from a wallet, so money can’t be added. Reload the page.",
      code: "NOT_ON_WALLET",
    },
    { status: 409 },
  );

/** Thrown inside a transaction once the organisation has left the wallet. */
class LeftWalletError extends Error {}

/** The fields a reuse answer reads, as the extended client returns them. */
type ReusableTopUp = {
  clientIdempotencyKey: string;
  amountPaise: number;
  status: string;
};

/** A replay of a key whose order is already minted answers with that order. */
function reusedOrderResponse(topUp: ReusableTopUp, gatewayOrderId: string) {
  return NextResponse.json(
    {
      topUpId: topUp.clientIdempotencyKey,
      razorpayOrderId: gatewayOrderId,
      keyId: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
      amountPaise: topUp.amountPaise,
      currency: SETTLEMENT_CURRENCY,
      status: topUp.status.toLowerCase(),
      reused: true,
    },
    { status: 200 },
  );
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "billing.read",
    canSponsor: true,
  });
  if (access.error) return access.error;

  const ba = await prisma.billingAccount.findFirst({
    where: { ownerOrgId: orgId },
    select: { id: true, fundingSource: true },
  });
  if (!ba || ba.fundingSource !== "WALLET") {
    return NextResponse.json(
      { error: "Wallet top-ups require WALLET funding" },
      { status: 404 },
    );
  }

  const url = new URL(req.url);
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
  const perPage = Math.min(
    100,
    Math.max(1, Number(url.searchParams.get("perPage") ?? 20)),
  );

  const where = { billingAccountId: ba.id };
  const [total, topUps] = await prisma.$transaction([
    prisma.walletTopUp.count({ where }),
    prisma.walletTopUp.findMany({
      where,
      // The mint claim is a server-side nonce, never a reader's business.
      omit: { orderMintClaimId: true, orderMintClaimedAt: true },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * perPage,
      take: perPage,
    }),
  ]);

  return NextResponse.json({
    data: topUps.map(withSettlementCurrency),
    meta: { total, page, perPage },
  });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  // OWNER-only: top-up moves real money. A MAINTAINER can queue
  // invites and edit programs, but spinning up an external Razorpay
  // charge should live with the person who pays the bill.
  // Also gated on org status=ACTIVE — a pre-verification org cannot
  // charge a card, so we reject before minting a Razorpay order.
  const access = await requireOrgAccess(orgId, {
    permission: "billing.manage",
    canSponsor: true,
    requireActive: true,
    onboarded: true,
  });
  if (access.error) return access.error;

  const raw = await req.json().catch(() => null);
  const parsed = TopUpBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { amountPaise, clientIdempotencyKey } = parsed.data;

  const ba = await prisma.billingAccount.findFirst({
    where: { ownerOrgId: orgId },
  });
  if (!ba) {
    return NextResponse.json(
      { error: "Organization does not have a BillingAccount" },
      { status: 404 },
    );
  }
  if (ba.fundingSource !== "WALLET") return notOnWallet();
  // Wallet money is organisation-funded billing, which needs a GST registration.
  try {
    assertOrgBillingAvailable(currentGstRegime());
  } catch (error) {
    const refused = refusalJson(error);
    if (!refused) throw error;
    return refused;
  }

  // Idempotent by client key: a replay reuses the minted order, or takes over
  // a placeholder whose order was never stamped instead of stranding the key.
  let reusedPendingPlaceholder = false;
  let reusedPlaceholderId: string | undefined;
  let reusedClaimId: string | null = null;
  let effectiveAmountPaise = amountPaise;

  if (clientIdempotencyKey) {
    const existing = await prisma.walletTopUp.findUnique({
      where: { clientIdempotencyKey },
      select: TOP_UP_REUSE_SELECT,
    });
    if (existing) {
      // Cross-tenant guard: the key is globally unique, so without
      // this check org B could probe the existence of org A's pending
      // top-up ids (reused:true vs 201) — or pre-claim a predictable key and
      // block the victim's funding POST entirely. A collision with another
      // org's key is a conflict, not a reuse.
      if (existing.billingAccount.ownerOrgId !== orgId) {
        return NextResponse.json(
          { error: "A top-up with this idempotency key already exists" },
          { status: 409 },
        );
      }
      if (existing.status !== "PENDING") {
        return NextResponse.json(
          {
            error: "This top-up is no longer payable",
            code: "TOPUP_NOT_PENDING",
          },
          { status: 409 },
        );
      }
      if (existing.gatewayOrderId) {
        return reusedOrderResponse(existing, existing.gatewayOrderId);
      }
      reusedPendingPlaceholder = true;
      reusedPlaceholderId = existing.id;
      reusedClaimId = existing.orderMintClaimId;
      effectiveAmountPaise = existing.amountPaise;
    }
  }

  // Random v4, not newId(): an idempotency key.
  const walletEntryOrderId =
    clientIdempotencyKey ?? `we_${randomUUID().replace(/-/g, "")}`;

  // Random v4, not newId(): a claim nonce. The holder alone may stamp the order.
  const claimId = randomUUID();
  const initiatedNote = `Top-up initiated by membership ${access.member.id}`;

  // The row is persisted before the order is minted, so a failure after the
  // mint leaves a row the abandoned-top-ups cleanup can reap.
  if (!reusedPendingPlaceholder) {
    try {
      await prisma.$transaction(async (tx) => {
        // The row must exist before a change of payment counts what is unfinished.
        if (!(await holdFundingSource(tx, ba.id, "WALLET"))) {
          throw new LeftWalletError();
        }
        await initiateTopUp(tx, {
          billingAccountId: ba.id,
          amountPaise: effectiveAmountPaise,
          clientIdempotencyKey: walletEntryOrderId,
          orderMintClaimId: claimId,
          notes: initiatedNote,
        });
      });
    } catch (err) {
      if (err instanceof LeftWalletError) return notOnWallet();
      // #1205-triage — the preflight lookup is not atomic with this insert. If
      // a concurrent request from ANY org claimed the same global key between
      // our lookup and here, the insert dies with P2002. Re-run the
      // ownership-aware lookup: same-org → surface as reuse; cross-org → 409.
      // Falling through to the generic error path would leak a 500 where a
      // deterministic idempotency answer exists.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002"
      ) {
        const winner = await prisma.walletTopUp.findUnique({
          where: { clientIdempotencyKey: walletEntryOrderId },
          select: TOP_UP_REUSE_SELECT,
        });
        if (winner?.billingAccount.ownerOrgId === orgId) {
          if (winner.status !== "PENDING") {
            return NextResponse.json(
              {
                error: "This top-up is no longer payable",
                code: "TOPUP_NOT_PENDING",
              },
              { status: 409 },
            );
          }
          if (winner.gatewayOrderId) {
            return reusedOrderResponse(winner, winner.gatewayOrderId);
          }
          reusedPendingPlaceholder = true;
          reusedPlaceholderId = winner.id;
          reusedClaimId = winner.orderMintClaimId;
          effectiveAmountPaise = winner.amountPaise;
        } else {
          return NextResponse.json(
            { error: "A top-up with this idempotency key already exists" },
            { status: 409 },
          );
        }
      } else {
        Sentry.captureException(
          err instanceof Error ? err : new Error(String(err)),
          { tags: { subsystem: "enterprise" } },
        );
        console.error(
          "[wallet/top-ups] placeholder WalletEntry persistence failed:",
          err,
        );
        return NextResponse.json(
          {
            error:
              err instanceof Error
                ? err.message
                : "Failed to record pending top-up",
          },
          { status: 500 },
        );
      }
    }
  }

  // A released claim is free; a held one may be taken over only once it is
  // stale, so a live mint is never raced. The compare and swap on the claim id
  // lets exactly one of several retries win.
  if (reusedPendingPlaceholder) {
    const claimedAt = new Date();
    const claimed = await prisma.$transaction(async (tx) => {
      if (!(await holdFundingSource(tx, ba.id, "WALLET"))) return null;
      return tx.walletTopUp.updateMany({
        where: {
          id: reusedPlaceholderId,
          status: "PENDING",
          gatewayOrderId: null,
          orderMintClaimId: reusedClaimId,
          ...(reusedClaimId !== null && {
            orderMintClaimedAt: {
              lt: new Date(claimedAt.getTime() - MINT_CLAIM_STALE_MS),
            },
          }),
        },
        data: { orderMintClaimId: claimId, orderMintClaimedAt: claimedAt },
      });
    });
    if (!claimed) return notOnWallet();
    if (claimed.count !== 1) {
      return NextResponse.json(
        {
          error: "Top-up creation is already in progress; please retry shortly",
          code: "TOPUP_IN_PROGRESS",
        },
        { status: 409 },
      );
    }
  }

  let razorpayOrderId: string;
  try {
    const order = await createRazorpayOrder({
      amount: effectiveAmountPaise,
      currency: SETTLEMENT_CURRENCY,
      paymentGateway: "RAZORPAY",
      // PaymentIntentParams.metadata insists on appointmentId/Type for
      // booking flows; org-level payments don't have an appointment so
      // we pass empty strings. The webhook routes purely off
      // `notes.type === "credit_purchase"`, never on appointment fields.
      metadata: {
        appointmentId: "",
        appointmentType: "",
        type: "credit_purchase",
        walletEntryOrderId,
        organizationId: orgId,
        billingAccountId: ba.id,
        // amountPaise duplicated in notes so the webhook can pass it
        // to confirmTopUp without a separate DB lookup.
        amountPaise: String(effectiveAmountPaise),
      },
    });
    razorpayOrderId = order.id;
  } catch (err) {
    // Razorpay refused or did not answer: reap a row this request created, or release a reused
    // row's claim so a retry can take it. Both match only while this request
    // still holds the claim, so a row another request took over is untouched.
    const held = {
      clientIdempotencyKey: walletEntryOrderId,
      orderMintClaimId: claimId,
      gatewayOrderId: null,
    };
    const release = reusedPendingPlaceholder
      ? prisma.walletTopUp.updateMany({
          where: held,
          data: { orderMintClaimId: null, orderMintClaimedAt: null },
        })
      : prisma.walletTopUp.deleteMany({ where: held });
    await release.catch((cleanupErr: unknown) =>
      console.error(
        "[wallet/top-ups] failed to release the unminted WalletTopUp:",
        cleanupErr,
      ),
    );
    const timedOut = orderTimeoutAnswer(err);
    if (timedOut) return timedOut;
    if (
      err instanceof PaymentError &&
      err.code === "RAZORPAY_NOT_INITIALIZED"
    ) {
      Sentry.logger.warn("[wallet/top-ups] payment gateway not configured", {
        tags: { subsystem: "enterprise" },
      });
      return NextResponse.json(
        {
          error:
            "Payment gateway not configured. Set RAZORPAY_KEY_ID and RAZORPAY_SECRET to enable top-ups.",
          errorType: err.code,
        },
        { status: 503 },
      );
    }
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "enterprise" } },
    );
    console.error("[wallet/top-ups] createRazorpayOrder failed:", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to initiate Razorpay order",
        errorType:
          err instanceof PaymentError ? err.code : "RAZORPAY_ORDER_FAILED",
      },
      { status: 502 },
    );
  }

  let stamped = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      ({ count: stamped } = await prisma.walletTopUp.updateMany({
        where: {
          clientIdempotencyKey: walletEntryOrderId,
          orderMintClaimId: claimId,
          gatewayOrderId: null,
        },
        data: { gatewayOrderId: razorpayOrderId },
      }));
      break;
    } catch (err) {
      if (attempt === 3) {
        Sentry.captureException(
          err instanceof Error ? err : new Error(String(err)),
          { tags: { subsystem: "enterprise" } },
        );
        console.error(
          "[wallet/top-ups] order stamp failed after 3 attempts:",
          err,
        );
      }
    }
  }
  if (stamped !== 1) {
    // Another request with this key took the claim over: answer with its order.
    const winner = await prisma.walletTopUp.findUnique({
      where: { clientIdempotencyKey: walletEntryOrderId },
      select: TOP_UP_REUSE_SELECT,
    });
    if (winner?.gatewayOrderId) {
      return reusedOrderResponse(winner, winner.gatewayOrderId);
    }
    return NextResponse.json(
      {
        error: "Failed to persist payment order reference; please retry",
        errorType: "TOPUP_ORDER_PERSIST_FAILED",
      },
      { status: 500 },
    );
  }

  try {
    await prisma.orgAuditLog.create({
      data: {
        organizationId: orgId,
        actorOrgMembershipId: access.member.id,
        category: "WALLET",
        action: AUDIT_ACTIONS.WALLET.WALLET_TOPUP,
        description: `Top-up initiated: ₹${(effectiveAmountPaise / 100).toLocaleString("en-IN")}`,
        details: {
          walletEntryOrderId,
          razorpayOrderId,
          amountPaise: effectiveAmountPaise,
        },
      },
    });
  } catch (err) {
    // Audit-log write failed, but the row already carries gatewayOrderId and
    // the Razorpay order is live: the top-up still settles on capture.
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "enterprise" } },
    );
    console.error(
      "[wallet/top-ups] audit-log write failed (top-up still valid):",
      err,
    );
  }

  return NextResponse.json(
    {
      // The top-up's clientIdempotencyKey, the URL parameter for polling.
      topUpId: walletEntryOrderId,
      // Drives Razorpay checkout (`new Razorpay({ order_id })`).
      razorpayOrderId,
      keyId: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
      amountPaise: effectiveAmountPaise,
      currency: SETTLEMENT_CURRENCY,
      status: "pending",
      reused: reusedPendingPlaceholder,
    },
    { status: reusedPendingPlaceholder ? 200 : 201 },
  );
}
