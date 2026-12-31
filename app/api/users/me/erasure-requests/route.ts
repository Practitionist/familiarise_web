/**
 * GET  /api/users/me/erasure-requests — show the user's open/most-recent request.
 * POST /api/users/me/erasure-requests — file a DPDP §12 erasure request.
 *
 * Idempotent POST: if the user already has an open (PENDING / IN_PROGRESS)
 * request, the route returns that row instead of creating a duplicate. The
 * partial-unique index on `(userId, status IN PENDING|IN_PROGRESS)` is the
 * DB-side guarantee; the route's lookup-then-insert pattern is the
 * friendly happy-path.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { withdrawUnusedRequestTx } from "@/lib/compliance/erasure/keep-account";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { soleOwnedOrganizations } from "@/lib/compliance/erasure/scrub-user";
import {
  sendNotice,
  stageReceivedNoticeTx,
} from "@/lib/compliance/erasure/notices";

const CreateBodySchema = z.object({
  reason: z.string().trim().min(1).max(1000).optional(),
});

export async function GET() {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;

  const requests = await prisma.erasureRequest.findMany({
    where: { userId: auth.session.user.id },
    orderBy: { requestedAt: "desc" },
    take: 10,
    omit: {
      openedById: true,
      openedByCleanUp: true,
      processedByAdminId: true,
    },
  });
  return NextResponse.json({ data: requests });
}

export async function POST(req: Request) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;

  const raw = await req.json().catch(() => null);
  const parsed = CreateBodySchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const userId = auth.session.user.id;

  const [existing, soleOwnedOrgs] = await Promise.all([
    prisma.erasureRequest.findFirst({
      where: {
        userId,
        status: { in: ["PENDING", "IN_PROGRESS"] },
        // The clean-up's own request becomes the person's below.
        NOT: { status: "PENDING", openedByCleanUp: true },
      },
    }),
    soleOwnedOrganizations(prisma, userId),
  ]);

  if (existing) {
    return NextResponse.json(
      {
        request: existing,
        blockedUntilResolved: soleOwnedOrgs,
      },
      { status: 200 },
    );
  }

  // The receipt is staged with the request, so a request that rolls back sends none.
  const { created, notice } = await prisma.$transaction(async (tx) => {
    await withdrawUnusedRequestTx(tx, userId);
    const request = await tx.erasureRequest.create({
      data: {
        userId,
        status: "PENDING",
        reason: parsed.data.reason ?? null,
      },
    });
    const { email } = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { email: true },
    });
    return {
      created: request,
      notice: await stageReceivedNoticeTx(tx, {
        id: request.id,
        userId,
        email,
      }),
    };
  });
  await sendNotice(notice);

  return NextResponse.json(
    {
      request: created,
      blockedUntilResolved: soleOwnedOrgs,
    },
    { status: 201 },
  );
}
