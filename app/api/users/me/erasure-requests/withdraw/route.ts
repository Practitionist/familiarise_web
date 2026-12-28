/**
 * POST /api/users/me/erasure-requests/withdraw — "Keep my account": the person takes back their own
 * request while it is PENDING. Once staff have started, or nothing is waiting, it answers 409.
 */

import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import {
  sendNotice,
  stageWithdrawnNoticeTx,
} from "@/lib/compliance/erasure/notices";

export async function POST() {
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return auth.error;
  const userId = auth.session.user.id;

  const done = await prisma.$transaction(async (tx) => {
    // The person's row first, as an erasure takes it, or the receipt could keep an address already
    // cleared. NO KEY: staff's doors hold the request while they key-share this row.
    await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
    // One conditional write, as staff's doors and the self-service deletion make: whoever moves the
    // request first has it, and the others match nothing.
    const [request] = await tx.erasureRequest.updateManyAndReturn({
      where: { userId, status: "PENDING" },
      data: { status: "WITHDRAWN", completedAt: new Date() },
      select: { id: true, status: true, completedAt: true },
    });
    if (!request) return null;
    const { email } = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { email: true },
    });
    const notice = await stageWithdrawnNoticeTx(tx, {
      id: request.id,
      userId,
      email,
    });
    return { request, notice };
  });
  if (!done) {
    const started = await prisma.erasureRequest.findFirst({
      where: { userId, status: "IN_PROGRESS" },
      select: { id: true },
    });
    return NextResponse.json(
      started
        ? {
            error:
              "We have already started deleting this account, so it can't be kept from here. Contact support now if you still want it.",
            code: "ERASURE_IN_PROGRESS",
          }
        : {
            error:
              "No deletion request is waiting on this account, so there is nothing to take back.",
            code: "ERASURE_REQUEST_CLOSED",
          },
      { status: 409 },
    );
  }
  await sendNotice(done.notice);
  return NextResponse.json({ request: done.request });
}
