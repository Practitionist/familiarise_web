/**
 * POST /api/users/me/erasure-requests/withdraw — "Keep my account": the person takes back their own
 * request while it is PENDING. Once staff have started, or nothing is waiting, it answers 409.
 */

import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { withdrawErasureTx } from "@/lib/compliance/erasure/keep-account";
import { sendNotice } from "@/lib/compliance/erasure/notices";

export async function POST() {
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return auth.error;
  const userId = auth.session.user.id;

  const done = await prisma.$transaction((tx) => withdrawErasureTx(tx, userId));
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
