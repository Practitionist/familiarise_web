/**
 * GET  /api/digital-products — the signed-in expert's own products.
 * POST /api/digital-products — create a DRAFT product owned by their profile.
 */
import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { readExpertProducts } from "@/lib/data/expert-products";
import { requireApiAuth } from "@/lib/auth-helpers";
import { createDigitalProductSchema } from "@/schemas/digital-products";
import {
  jsonError,
  parseBody,
  productSlug,
} from "@/lib/digital-products/creator";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";

export async function GET() {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const expertProfileId = auth.session.user.expertProfileId;
  if (!expertProfileId) {
    return jsonError(403, "EXPERT_REQUIRED", "Only experts sell products");
  }
  const products = await readExpertProducts(expertProfileId);
  return NextResponse.json({ data: products.map(withSettlementCurrency) });
}

export async function POST(request: Request) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const expertProfileId = auth.session.user.expertProfileId;
  if (!expertProfileId) {
    return jsonError(403, "EXPERT_REQUIRED", "Only experts sell products");
  }
  const body = await parseBody(request, createDigitalProductSchema);
  if (!body.ok) return body.error;

  try {
    const product = await prisma.digitalProduct.create({
      data: {
        ...body.data,
        expertProfileId,
        slug: productSlug(body.data.title),
        status: "DRAFT",
      },
      select: { id: true, slug: true, status: true },
    });
    return NextResponse.json({ data: product }, { status: 201 });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return jsonError(409, "SLUG_TAKEN", "Please try again");
    }
    throw error;
  }
}
