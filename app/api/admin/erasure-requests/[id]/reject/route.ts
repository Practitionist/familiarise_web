/**
 * POST /api/admin/erasure-requests/[id]/reject
 *
 * Admin rejects a PENDING erasure request (e.g. user is a financial obligor
 * with an open dispute). Required `reason` is stored on the row so the
 * user can see why; a future automated reply path will surface it.
 */

import { NextResponse, type NextRequest } from "next/server";
import * as z from "zod";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";

const BodySchema = z.object({
  reason: z.string().trim().min(1).max(2000),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireBackofficeSurface("compliance.manage");
  if (auth.error) return auth.error;
  const { id } = await params;

  const raw = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "reason is required", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }

  // One conditional write on the status alone: whoever starts the erasure claims the request by
  // moving it on, and a scrub cannot be undone, so a claimed request is never rejected.
  const [updated] = await prisma.erasureRequest.updateManyAndReturn({
    where: {
      id,
      status: "PENDING",
      user: { erasedAt: null },
    },
    data: {
      status: "REJECTED",
      processedByAdminId: auth.session.user.id,
      notes: parsed.data.reason,
      completedAt: new Date(),
    },
  });
  if (updated) return NextResponse.json({ request: updated });

  const current = await prisma.erasureRequest.findUnique({
    where: { id },
    select: { status: true, user: { select: { erasedAt: true } } },
  });
  if (!current) {
    return NextResponse.json({ error: "Request not found" }, { status: 404 });
  }
  if (current.status === "COMPLETED" || current.status === "REJECTED") {
    return NextResponse.json(
      { error: `Request is already ${current.status}` },
      { status: 409 },
    );
  }
  if (current.user && !current.user.erasedAt) {
    return NextResponse.json(
      {
        error:
          "This erasure is already being processed, so the request can no longer be rejected.",
        code: "ERASURE_IN_PROGRESS",
      },
      { status: 409 },
    );
  }
  return NextResponse.json(
    {
      error:
        "This person's data has already been erased, so the request can no longer be rejected.",
      code: "ERASURE_ALREADY_DONE",
    },
    { status: 409 },
  );
}
