/**
 * GET  /api/admin/referrals/credits — credits with their owner, code and usages (staff and admins).
 * POST /api/admin/referrals/credits — an admin gives one credit up to `REFERRAL_CREDIT_MAX_PAISE`: a fresh sign-in, a
 * reason, and a key so a repeated press gives it once.
 */

import { NextRequest, NextResponse } from "next/server";
import { CreditSource, Prisma } from "@prisma/client";
import { z } from "zod";

import prisma from "@/lib/prisma";
import { searchId } from "@/schemas/common/id";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import {
  SETTLEMENT_CURRENCY,
  withSettlementCurrency,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";
import { REFERRAL_CREDIT_MAX_PAISE } from "@/lib/referrals/credit-limit";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const CreditSourceSchema = z.nativeEnum(CreditSource);

const CreditStatusFilterSchema = z.enum([
  "PENDING",
  "ACTIVE",
  "EXHAUSTED",
  "EXPIRED",
  "REVERSED",
]);

const GetQuerySchema = z.object({
  userId: z.string().trim().min(1).optional(),
  q: z.string().trim().max(200).optional(),
  source: CreditSourceSchema.optional(),
  status: CreditStatusFilterSchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

/** A credit matches a search on its whole id, its user's whole id, or the user's email, name or referral code. */
function creditSearchWhere(q: string): Prisma.ReferralCreditWhereInput {
  const qId = searchId(q);
  return {
    OR: [
      ...(qId ? [{ id: qId }] : []),
      ...(qId ? [{ userId: qId }] : []),
      { user: { email: { contains: q, mode: "insensitive" } } },
      { user: { name: { contains: q, mode: "insensitive" } } },
      {
        user: {
          referralCode: {
            is: {
              OR: [
                { code: { contains: q, mode: "insensitive" } },
                { customCode: { contains: q, mode: "insensitive" } },
              ],
            },
          },
        },
      },
    ],
  };
}

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("referrals.read");
  if (auth.error) return auth.error;

  const sp = new URL(req.url).searchParams;
  const rawQuery: Record<string, string> = {};
  for (const key of ["userId", "q", "source", "status", "page", "limit"]) {
    const val = sp.get(key);
    if (val !== null && val.trim() !== "") {
      rawQuery[key] = val.trim();
    }
  }

  const parsed = GetQuerySchema.safeParse(rawQuery);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: parsed.error.issues[0]?.message ?? "Invalid query parameters",
        code: "INVALID_QUERY",
      },
      { status: 400 },
    );
  }

  const { userId, q, source, status, page, limit } = parsed.data;
  const andConditions: Prisma.ReferralCreditWhereInput[] = [];

  if (userId) {
    andConditions.push({ userId });
  }
  if (source) {
    andConditions.push({ source });
  }
  if (q) {
    andConditions.push(creditSearchWhere(q));
  }

  const now = new Date();
  if (status === "REVERSED") {
    andConditions.push({ reversedAt: { not: null } });
  } else if (status === "EXHAUSTED") {
    andConditions.push({
      reversedAt: null,
      remainingAmountPaise: 0,
    });
  } else if (status === "EXPIRED") {
    andConditions.push({
      reversedAt: null,
      remainingAmountPaise: { gt: 0 },
      expiresAt: { lte: now },
    });
  } else if (status === "PENDING") {
    andConditions.push({ reversedAt: null, state: "PENDING" });
  } else if (status === "ACTIVE") {
    andConditions.push({
      reversedAt: null,
      state: "VESTED",
      remainingAmountPaise: { gt: 0 },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    });
  }

  const where: Prisma.ReferralCreditWhereInput =
    andConditions.length > 0 ? { AND: andConditions } : {};

  const skip = (page - 1) * limit;
  const [credits, total] = await Promise.all([
    prisma.referralCredit.findMany({
      relationLoadStrategy: "join",
      where,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            referralCode: {
              select: {
                code: true,
                customCode: true,
              },
            },
          },
        },
        usages: {
          select: {
            id: true,
            paymentId: true,
            amountPaise: true,
            originalAmountPaise: true,
            restoredAmountPaise: true,
            createdAt: true,
          },
          orderBy: { createdAt: "desc" },
        },
      },
      // Newest first; the id breaks a tie so a page never repeats a credit.
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
    }),
    prisma.referralCredit.count({ where }),
  ]);

  return NextResponse.json(
    withAmountCurrency({
      data: credits.map(withSettlementCurrency),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    }),
  );
}

const IssueCreditShape = {
  userId: z.string().trim().min(1, "User ID or email is required"),
  amountPaise: z
    .number()
    .int("Amount in paise must be an integer")
    .positive("Amount in paise must be positive")
    .max(
      REFERRAL_CREDIT_MAX_PAISE,
      `One credit can be ${formatCurrencyAmountDroppingZeroFraction(REFERRAL_CREDIT_MAX_PAISE, "INR")} at most.`,
    ),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .pipe(z.literal("INR"))
    .default("INR"),
  source: z.enum(["COMPENSATION", "MANUAL"]).default("COMPENSATION"),
  expiresAt: z.string().datetime().nullable().optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
};

function matchesIdempotentCreditReplay(
  existing: {
    userId: string;
    amountPaise: number | bigint;
    source: string;
    expiresAt?: Date | string | null;
    reason?: string | null;
  },
  userId: string,
  body: {
    amountPaise: number;
    source: string;
    expiresAt?: string | null;
    reason: string;
  },
): boolean {
  const existingExpiryMs = existing.expiresAt
    ? new Date(existing.expiresAt).getTime()
    : null;
  const requestedExpiryMs = body.expiresAt
    ? new Date(body.expiresAt).getTime()
    : null;
  return (
    existing.userId === userId &&
    Number(existing.amountPaise) === body.amountPaise &&
    existing.source === body.source &&
    existingExpiryMs === requestedExpiryMs &&
    (existing.reason ?? "") === body.reason
  );
}

export const POST = withOpsAction(
  "referrals.manage",
  "referrals.credit.issue",
  IssueCreditShape,
  {
    mode: "tx",
    run: async (tx, ctx) => {
      const { body, actor, opsActionId } = ctx;

      // Resolve user by id first, or by email if an email address was supplied.
      const user = body.userId.includes("@")
        ? await tx.user.findFirst({
            where: { email: { equals: body.userId, mode: "insensitive" } },
            select: { id: true, email: true, name: true },
          })
        : await tx.user.findUnique({
            where: { id: body.userId },
            select: { id: true, email: true, name: true },
          });

      if (!user) {
        throw new OpsRefusal("USER_NOT_FOUND", "Target user not found.", 404);
      }

      const idempotencyKey = body.idempotencyKey ?? `ops:${opsActionId}`;
      const existing = await tx.referralCredit.findUnique({
        where: { idempotencyKey },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
          usages: true,
        },
      });
      if (existing) {
        if (matchesIdempotentCreditReplay(existing, user.id, body)) {
          return {
            target: { kind: "ReferralCredit", id: existing.id },
            status: 200,
            response: {
              credit: withSettlementCurrency(existing),
              replayed: true,
            },
            after: {
              userId: existing.userId,
              amountPaise: Number(existing.amountPaise),
              currency: SETTLEMENT_CURRENCY,
              source: existing.source,
              expiresAt: existing.expiresAt?.toISOString() ?? null,
              idempotencyKey,
              replayed: true,
            },
          };
        }
        throw new OpsRefusal(
          "DUPLICATE_IDEMPOTENCY_KEY",
          "A referral credit with this idempotency key already exists with a different payload.",
          409,
        );
      }

      const expiresAtDate = body.expiresAt ? new Date(body.expiresAt) : null;
      if (expiresAtDate && expiresAtDate <= new Date()) {
        throw new OpsRefusal(
          "INVALID_EXPIRY",
          "Expiration date must be in the future.",
          400,
        );
      }

      const now = new Date();
      let credit;
      try {
        await tx.$executeRaw`SAVEPOINT sp_issue_referral_credit`;
        // Issued spendable: VESTED with vestedAt, so the liability always equals Σ vested unredeemed.
        credit = await tx.referralCredit.create({
          data: {
            userId: user.id,
            amountPaise: body.amountPaise,
            usedAmountPaise: 0,
            remainingAmountPaise: body.amountPaise,
            source: body.source,
            expiresAt: expiresAtDate,
            idempotencyKey,
            reason: body.reason,
            issuedBy: actor.userId,
            state: "VESTED",
            vestedAt: now,
          },
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
            usages: true,
          },
        });
        await tx.$executeRaw`RELEASE SAVEPOINT sp_issue_referral_credit`;
      } catch (err) {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT sp_issue_referral_credit`.catch(
          () => undefined,
        );
        if (isUniqueViolationOn(err, "idempotencyKey")) {
          const raced = await tx.referralCredit.findUnique({
            where: { idempotencyKey },
            include: {
              user: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                },
              },
              usages: true,
            },
          });
          if (raced && matchesIdempotentCreditReplay(raced, user.id, body)) {
            return {
              target: { kind: "ReferralCredit", id: raced.id },
              status: 200,
              response: {
                credit: withSettlementCurrency(raced),
                replayed: true,
              },
              after: {
                userId: raced.userId,
                amountPaise: Number(raced.amountPaise),
                currency: SETTLEMENT_CURRENCY,
                source: raced.source,
                expiresAt: raced.expiresAt?.toISOString() ?? null,
                idempotencyKey,
                replayed: true,
              },
            };
          }
          throw new OpsRefusal(
            "DUPLICATE_IDEMPOTENCY_KEY",
            "A referral credit with this idempotency key already exists.",
            409,
          );
        }
        throw err;
      }

      await postLedgerTxn(tx, {
        idempotencyKey: `referral-issue:${credit.id}`,
        kind: "REFERRAL_CREDIT",
        description: `Referral credit ${credit.id} issued by ops`,
        postings: [
          {
            account: { kind: "PLATFORM_PROMO" },
            direction: "DEBIT",
            amountPaise: body.amountPaise,
          },
          {
            account: { kind: "REFERRAL_CREDIT_LIABILITY" },
            direction: "CREDIT",
            amountPaise: body.amountPaise,
          },
        ],
      });

      return {
        target: { kind: "ReferralCredit", id: credit.id },
        status: 201,
        response: { credit: withSettlementCurrency(credit) },
        after: {
          userId: user.id,
          amountPaise: body.amountPaise,
          currency: SETTLEMENT_CURRENCY,
          source: credit.source,
          idempotencyKey,
        },
      };
    },
  },
  { stepUp: true },
);
