/**
 * GET  /api/organizations/[orgId]/digital-products — the organisation's own products.
 * POST /api/organizations/[orgId]/digital-products — create a DRAFT product the organisation owns.
 *
 * Both pass the organisation catalog's gates (`catalog.manage` on a hosting
 * organisation); creating also needs an ACTIVE organisation and hosting
 * organisations enabled. A product is PUBLIC: the create schema takes no visibility.
 */
import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";
import { createDigitalProductSchema } from "@/schemas/digital-products";
import {
  jsonError,
  parseBody,
  productSlug,
} from "@/lib/digital-products/creator";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";

type RouteParams = { params: Promise<{ orgId: string }> };

export async function GET(_request: Request, { params }: RouteParams) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "catalog.manage",
    canHost: true,
  });
  if (access.error) return access.error;
  const products = await prisma.digitalProduct.findMany({
    relationLoadStrategy: "join",
    where: { organizationId: orgId, expertProfileId: null },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      id: true,
      title: true,
      slug: true,
      category: true,
      pricePaise: true,
      status: true,
      takenDownAt: true,
      publishedAt: true,
      createdAt: true,
      _count: {
        select: {
          assets: { where: { status: "VERIFIED" } },
          purchases: { where: { status: "SUCCEEDED" } },
        },
      },
    },
  });
  return NextResponse.json({ data: products.map(withSettlementCurrency) });
}

export async function POST(request: Request, { params }: RouteParams) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "catalog.manage",
    canHost: true,
    requireActive: true,
  });
  if (access.error) return access.error;
  if (!isHostOrgsEnabled()) {
    return jsonError(
      409,
      "HOST_ORGS_DISABLED",
      "Organisations cannot sell products right now",
    );
  }
  const body = await parseBody(request, createDigitalProductSchema);
  if (!body.ok) return body.error;

  try {
    const product = await prisma.digitalProduct.create({
      data: {
        ...body.data,
        organizationId: orgId,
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
